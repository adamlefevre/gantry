import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

export interface MockRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export interface IssuedToken {
  token: string;
  installationId: number;
  repositories: string[];
  permissions: Record<string, string>;
}

/**
 * The slice of GitHub's REST API Gantry uses:
 * - GET /repos/:owner/:repo/issues/:n, from `issues` (no auth needed, as for a public repo);
 * - POST /app/installations/:id/access_tokens, which checks the app JWT's RS256 signature
 *   against `appPublicKey` and its issuer against `appId`;
 * - the Git Data API (git/commits, git/trees, git/refs) and POST /pulls, which need one of the
 *   installation tokens it issued, for that repo, with the permission the call needs.
 */
export class MockGitHubServer {
  private server: http.Server | null = null;
  public url = "";
  /** "owner/repo#n" → issue JSON as the REST API returns it. */
  public issues = new Map<string, Record<string, unknown>>();
  public requests: MockRequest[] = [];
  /** Set to make every request answer with this status (e.g. 403 for rate limiting). */
  public forceStatus: number | null = null;
  /** "METHOD /path" (exact, without the query) → status to answer with instead. */
  public failRoutes = new Map<string, number>();

  /** The GitHub App: its ID and public key, and the repos each installation covers ("owner/repo"). */
  public appId = "";
  public appPublicKey: crypto.KeyObject | null = null;
  public installations = new Map<number, string[]>();
  public tokens: IssuedToken[] = [];

  /** Created through the Git Data API, newest last. */
  public trees: Array<{ repo: string; body: any; sha: string }> = [];
  public commits: Array<{ repo: string; body: any; sha: string }> = [];
  public refs = new Map<string, string>();
  /** Writes to issues, oldest first: "POST /comments", "POST /labels", "DELETE /labels/<name>". */
  public issueWrites: Array<{ repo: string; issue: number; call: string; body: any }> = [];
  public pulls: Array<{ repo: string; body: any; number: number }> = [];

  async start(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        let text = "";
        for await (const chunk of req) text += chunk;
        let body: any = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = { raw: text };
        }
        const path = req.url || "/";
        const method = req.method || "GET";
        this.requests.push({ method, path, headers: req.headers, body });
        const send = (status: number, data: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (this.forceStatus) return send(this.forceStatus, { message: "forced" });
        const forced = this.failRoutes.get(`${method} ${path.split("?")[0]}`);
        if (forced) return send(forced, { message: "forced failure" });
        try {
          this.route(method, path, req.headers, body, send);
        } catch (e: any) {
          send(500, { message: e.message });
        }
      });
      this.server.listen(0, "127.0.0.1", () => {
        this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
        resolve(this.url);
      });
      this.server.on("error", reject);
    });
  }

  private route(
    method: string,
    path: string,
    headers: http.IncomingHttpHeaders,
    body: any,
    send: (status: number, data: unknown) => void
  ): void {
    const bearer = (headers.authorization ?? "").replace(/^Bearer /, "");

    const tokenMatch = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (tokenMatch && method === "POST") {
      if (!this.verifyJwt(bearer)) return send(401, { message: "A JSON web token could not be decoded" });
      const installationId = Number(tokenMatch[1]);
      const installed = this.installations.get(installationId);
      if (!installed) return send(404, { message: "Not Found" });
      const names: string[] = body?.repositories ?? [];
      const repos = names.map((n) => installed.find((full) => full.split("/")[1] === n));
      if (repos.length === 0 || repos.some((r) => !r)) {
        return send(422, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." });
      }
      const issued: IssuedToken = {
        token: `ghs_mock_${this.tokens.length + 1}`,
        installationId,
        repositories: repos as string[],
        permissions: body?.permissions ?? {},
      };
      this.tokens.push(issued);
      return send(201, { token: issued.token, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }

    const issueMatch = path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
    if (issueMatch && method === "GET") {
      if (bearer.startsWith("ghs_") && !this.tokenFor(bearer, `${issueMatch[1]}/${issueMatch[2]}`, "issues", "read")) {
        return send(403, { message: "Resource not accessible by integration" });
      }
      const issue = this.issues.get(`${issueMatch[1]}/${issueMatch[2]}#${issueMatch[3]}`);
      return issue ? send(200, issue) : send(404, { message: "Not Found" });
    }

    const repoMatch = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)$/);
    if (!repoMatch) return send(404, { message: "Not Found" });
    const repo = `${repoMatch[1]}/${repoMatch[2]}`;
    const rest = repoMatch[3];
    const issueWrite = rest.match(/^\/issues\/(\d+)(\/comments|\/labels(?:\/[^/]+)?)$/);
    if (issueWrite && method !== "GET") {
      if (!this.tokenFor(bearer, repo, "issues", "write")) return send(403, { message: "Resource not accessible by integration" });
      this.issueWrites.push({ repo, issue: Number(issueWrite[1]), call: `${method} ${decodeURIComponent(issueWrite[2])}`, body });
      return send(method === "POST" ? 201 : 200, {});
    }
    const need = rest === "/pulls" ? "pull_requests" : "contents";
    if (!this.tokenFor(bearer, repo, need, method === "GET" ? "read" : "write")) {
      return send(403, { message: "Resource not accessible by integration" });
    }

    const commitGet = rest.match(/^\/git\/commits\/([0-9a-f]{40})$/);
    if (commitGet && method === "GET") {
      return send(200, { sha: commitGet[1], tree: { sha: `basetree${commitGet[1].slice(0, 32)}` } });
    }
    if (rest === "/git/trees" && method === "POST") {
      const sha = crypto.createHash("sha1").update(JSON.stringify(body)).digest("hex");
      this.trees.push({ repo, body, sha });
      return send(201, { sha });
    }
    if (rest === "/git/commits" && method === "POST") {
      const sha = crypto.createHash("sha1").update("commit" + JSON.stringify(body)).digest("hex");
      this.commits.push({ repo, body, sha });
      return send(201, { sha });
    }
    if (rest === "/git/refs" && method === "POST") {
      const key = `${repo}:${body?.ref}`;
      if (this.refs.has(key)) return send(422, { message: "Reference already exists" });
      this.refs.set(key, body?.sha);
      return send(201, { ref: body?.ref, object: { sha: body?.sha } });
    }
    if (rest === "/pulls" && method === "POST") {
      if (!this.refs.has(`${repo}:refs/heads/${body?.head}`)) return send(422, { message: "head does not exist" });
      const number = 100 + this.pulls.length;
      this.pulls.push({ repo, body, number });
      return send(201, { number, html_url: `https://github.com/${repo}/pull/${number}`, draft: body?.draft === true });
    }
    return send(404, { message: "Not Found" });
  }

  /** An installation token this server issued, for `repo`, with at least `level` on `permission`. */
  private tokenFor(token: string, repo: string, permission: string, level: "read" | "write"): IssuedToken | undefined {
    const t = this.tokens.find((x) => x.token === token);
    if (!t || !t.repositories.includes(repo)) return undefined;
    const granted = t.permissions[permission];
    return granted === "write" || (level === "read" && granted === "read") ? t : undefined;
  }

  private verifyJwt(jwt: string): boolean {
    if (!this.appPublicKey) return false;
    const [h, p, s] = jwt.split(".");
    if (!h || !p || !s) return false;
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    const ok = crypto.verify("RSA-SHA256", Buffer.from(`${h}.${p}`), this.appPublicKey, Buffer.from(s, "base64url"));
    const now = Math.floor(Date.now() / 1000);
    return (
      ok &&
      header.alg === "RS256" &&
      String(payload.iss) === this.appId &&
      payload.iat <= now &&
      payload.exp > now &&
      payload.exp - payload.iat <= 600
    );
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }
}
