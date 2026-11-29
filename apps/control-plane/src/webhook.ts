import type { Env } from "./TaskCoordinator";
import { isAllowed, parseAllowlist } from "./repoPolicy";

/**
 * POST /webhooks/github: the GitHub App's webhook. Adding the trigger label (`ready-for-agent`
 * by default) to an open issue in an allowed repo starts an issue task that ends in a draft PR.
 *
 * GitHub signs each delivery with the webhook secret (X-Hub-Signature-256), and that signature
 * is the only thing that authenticates the caller, so the route fails closed: no secret or no
 * App credentials, no task. Who may start a task is whoever may label issues in the repo
 * (triage access or more); the issue's own text is still untrusted.
 */

export const DEFAULT_TRIGGER_LABEL = "ready-for-agent";
/** GitHub caps payloads at 25 MB; an issues event is a few KB. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Body the Worker sends the task's Durable Object on its internal /webhook-start path. */
export interface WebhookStartBody {
  taskId: string;
  deliveryId: string;
  installationId: number;
  owner: string;
  repo: string;
  issue: number;
  /** The repo's default branch: what the sandbox checks out and the PR targets. */
  defaultBranch: string;
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const DELIVERY_RE = /^[A-Za-z0-9-]{1,100}$/;

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Checks `sha256=<hex>` against an HMAC-SHA256 of the raw body. WebCrypto's verify compares in constant time. */
export async function verifySignature(secret: string, body: Uint8Array, header: string | null): Promise<boolean> {
  const m = header?.match(/^sha256=([0-9a-fA-F]{64})$/);
  const signature = m ? hexToBytes(m[1]) : null;
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, body);
}

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status });
/** 200 with a reason: GitHub's delivery log shows it, and a non-2xx would read as a failure. */
const ignored = (reason: string) => json(200, { ignored: reason });

/** Task ID for an issue: one Durable Object per issue, so two deliveries for it meet in one place. */
export function webhookTaskId(owner: string, repo: string, issue: number): string {
  return `gh-${owner}-${repo}-${issue}`.toLowerCase();
}

export async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (!env.GITHUB_WEBHOOK_SECRET || !env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    return json(503, { error: "the GitHub App isn't configured on this Worker" });
  }

  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_WEBHOOK_BYTES) return json(413, { error: "payload too large" });
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_WEBHOOK_BYTES) return json(413, { error: "payload too large" });

  if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256")))) {
    return json(401, { error: "bad or missing signature" });
  }

  // Everything below is signed by GitHub, but it still describes untrusted things (the issue).
  const event = request.headers.get("X-GitHub-Event") ?? "";
  const deliveryId = request.headers.get("X-GitHub-Delivery") ?? "";
  if (!DELIVERY_RE.test(deliveryId)) return json(400, { error: "missing X-GitHub-Delivery" });
  if (event === "ping") return json(200, { ok: true });
  if (event !== "issues") return ignored(`event ${event.slice(0, 50)}`);

  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json(400, { error: "body isn't JSON" });
  }

  const trigger = (env.GANTRY_TRIGGER_LABEL || DEFAULT_TRIGGER_LABEL).toLowerCase();
  if (payload?.action !== "labeled") return ignored(`issues.${String(payload?.action).slice(0, 50)}`);
  const label = payload?.label?.name;
  // GitHub label names are unique without regard to case.
  if (typeof label !== "string" || label.toLowerCase() !== trigger) return ignored("not the trigger label");

  const issue = payload?.issue;
  if (!issue || typeof issue.number !== "number" || !Number.isSafeInteger(issue.number) || issue.number < 1) {
    return json(400, { error: "no issue in the payload" });
  }
  if (issue.pull_request) return ignored("labeled a pull request, not an issue");
  if (issue.state !== "open") return ignored("the issue is closed");

  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  const defaultBranch = payload?.repository?.default_branch;
  const installationId = payload?.installation?.id;
  if (typeof owner !== "string" || typeof repo !== "string" || !OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") {
    return json(400, { error: "no valid repository in the payload" });
  }
  if (typeof defaultBranch !== "string" || defaultBranch.length === 0) {
    return json(400, { error: "no default branch in the payload" });
  }
  if (typeof installationId !== "number" || !Number.isSafeInteger(installationId) || installationId < 1) {
    return json(400, { error: "no installation in the payload" });
  }
  // The App may be installed on more repos than Gantry works on; the allowlist decides.
  if (!isAllowed(parseAllowlist(env.GANTRY_ALLOWED_REPOS), owner, repo)) {
    return json(403, { error: `${owner}/${repo} is not in GANTRY_ALLOWED_REPOS` });
  }

  const taskId = webhookTaskId(owner, repo, issue.number);
  const start: WebhookStartBody = { taskId, deliveryId, installationId, owner, repo, issue: issue.number, defaultBranch };
  const stub = env.TASK_COORDINATOR.get(env.TASK_COORDINATOR.idFromName(taskId));
  // /webhook-start is internal: the router only forwards /api/tasks/:id/{start,status,steps,ws}.
  return stub.fetch(
    new Request("https://do/webhook-start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(start),
    })
  );
}
