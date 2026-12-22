import { githubHeaders } from "./githubApp";

/** The label an issue gets when Gantry's change failed its check (docs/agents/triage-labels.md). */
export const HUMAN_LABEL = "ready-for-human";

/**
 * Hands an issue back to a person: a comment saying why there's no PR, then `ready-for-human` in
 * place of the trigger label. The comment goes first, so a relabel that fails still leaves the reason.
 */
export async function handIssueToHuman(opts: {
  apiUrl?: string;
  /** An installation token with Issues write, on this repo only. */
  token: string;
  owner: string;
  repo: string;
  issue: number;
  triggerLabel: string;
  comment: string;
}): Promise<void> {
  const base = `${(opts.apiUrl || "https://api.github.com").replace(/\/$/, "")}/repos/${opts.owner}/${opts.repo}/issues/${opts.issue}`;
  const call = async (method: string, path: string, body?: unknown, allow404 = false) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...githubHeaders(opts.token), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const detail = await res.text().catch(() => "");
    if (!res.ok && !(allow404 && res.status === 404)) {
      throw new Error(`GitHub ${method} issue${path} failed (${res.status}): ${detail.slice(0, 300)}`);
    }
  };
  await call("POST", "/comments", { body: opts.comment });
  await call("POST", "/labels", { labels: [HUMAN_LABEL] });
  // 404: someone took the trigger label off while the run was going.
  await call("DELETE", `/labels/${encodeURIComponent(opts.triggerLabel)}`, undefined, true);
}
