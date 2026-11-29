/**
 * Gantry's GitHub App: an app JWT signed with the App's private key, traded for short-lived
 * installation tokens. Each token is narrowed to the one repo a task works on and to the
 * permissions that one call needs, so a token that leaked would reach little.
 *
 * Only the Worker holds the private key and the tokens. None of them goes to the sandbox.
 */

export interface GitHubAppCredentials {
  /** The App's ID (or its client ID): the JWT's issuer. */
  appId: string;
  /** The PEM GitHub generates (PKCS#1, "BEGIN RSA PRIVATE KEY"), or the same key as PKCS#8. */
  privateKey: string;
  /** Defaults to https://api.github.com. Tests point it at a mock server. */
  apiUrl?: string;
}

/** Installation permissions Gantry ever asks for. The App must have been granted at least these. */
export type InstallationPermissions = Partial<Record<"contents" | "pull_requests" | "issues" | "metadata", "read" | "write">>;

export class GitHubAppError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const githubHeaders = (token: string): Record<string, string> => ({
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  // Generic client name: never the user's identity.
  "User-Agent": "gantry-control-plane",
  Authorization: `Bearer ${token}`,
});

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemBody(pem: string): { label: string; der: Uint8Array } {
  // Secrets stores sometimes turn the newlines into literal "\n"; accept both.
  const text = pem.replace(/\\n/g, "\n").trim();
  const m = text.match(/^-----BEGIN ([A-Z ]+)-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END \1-----$/);
  if (!m) throw new GitHubAppError(500, "GITHUB_APP_PRIVATE_KEY isn't a PEM private key");
  const bin = atob(m[2].replace(/\s+/g, ""));
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return { label: m[1], der };
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array | number[]): number[] {
  return [tag, ...derLength(content.length), ...content];
}

/**
 * Wraps a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo, which is what WebCrypto imports:
 * SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING { pkcs1 } }.
 */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = der(0x04, pkcs1);
  return new Uint8Array(der(0x30, [...version, ...rsaEncryption, ...octets]));
}

export async function importAppPrivateKey(pem: string): Promise<CryptoKey> {
  const { label, der: body } = pemBody(pem);
  let pkcs8: Uint8Array;
  if (label === "RSA PRIVATE KEY") pkcs8 = pkcs1ToPkcs8(body);
  else if (label === "PRIVATE KEY") pkcs8 = body;
  else throw new GitHubAppError(500, `GITHUB_APP_PRIVATE_KEY is a ${label}, not an RSA private key`);
  try {
    return await crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch {
    throw new GitHubAppError(500, "GITHUB_APP_PRIVATE_KEY couldn't be read as an RSA private key");
  }
}

/**
 * The app JWT GitHub wants: RS256, dated 60 s in the past (for clock drift) and expiring 8 minutes
 * from now (GitHub allows at most 10).
 */
export async function createAppJwt(appId: string, privateKeyPem: string, now: Date = new Date()): Promise<string> {
  const key = await importAppPrivateKey(privateKeyPem);
  const iat = Math.floor(now.getTime() / 1000) - 60;
  const enc = new TextEncoder();
  const header = base64UrlEncode(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64UrlEncode(enc.encode(JSON.stringify({ iat, exp: iat + 540, iss: appId })));
  const signingInput = `${header}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(signingInput)));
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * A token for one installation, limited to `repo` and to `permissions`. GitHub refuses the
 * request if the App isn't installed on that repo or lacks a permission asked for.
 */
export async function createInstallationToken(
  creds: GitHubAppCredentials,
  installationId: number,
  repo: string,
  permissions: InstallationPermissions
): Promise<string> {
  const apiUrl = (creds.apiUrl || "https://api.github.com").replace(/\/$/, "");
  const jwt = await createAppJwt(creds.appId, creds.privateKey);
  const res = await fetch(`${apiUrl}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { ...githubHeaders(jwt), "Content-Type": "application/json" },
    body: JSON.stringify({ repositories: [repo], permissions }),
  });
  if (!res.ok) {
    // GitHub's message says which part is wrong (not installed on the repo, a missing permission,
    // a bad key); it holds no secret.
    const detail = await res.text().catch(() => "");
    throw new GitHubAppError(res.status, `GitHub refused an installation token (${res.status}): ${detail.slice(0, 300)}`);
  }
  const data = (await res.json()) as { token?: unknown };
  if (typeof data.token !== "string") throw new GitHubAppError(502, "GitHub's installation token response had no token");
  return data.token;
}
