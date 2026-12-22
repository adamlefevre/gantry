import { githubHeaders } from "./githubApp";
import type { RedGreenReport } from "./redGreen";
import type { ChangedFile } from "./workspaceChanges";

/**
 * Turns the agent's changes into a branch and a draft PR, through GitHub's Git Data API:
 * a tree on top of the checked-out commit's tree, a commit whose parent is that commit, a new
 * branch, then the PR. Nothing is pushed from the sandbox, and an existing branch is never moved.
 */

export interface OpenPullRequestOptions {
  apiUrl?: string;
  /** An installation token with Contents and Pull requests write, on this repo only. */
  token: string;
  owner: string;
  repo: string;
  /** The branch the PR targets (the repo's default branch, which the sandbox checked out). */
  base: string;
  /** The commit the sandbox checked out: the new commit's parent. */
  baseCommit: string;
  /** New branch name, without refs/heads/. Must not exist yet. */
  branch: string;
  files: ChangedFile[];
  commitMessage: string;
  title: string;
  body: string;
}

export interface OpenedPullRequest {
  number: number;
  url: string;
  branch: string;
  commitSha: string;
}

export class PullRequestError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(opts: OpenPullRequestOptions, method: string, path: string, body?: unknown): Promise<T> {
  const apiUrl = (opts.apiUrl || "https://api.github.com").replace(/\/$/, "");
  const res = await fetch(`${apiUrl}/repos/${opts.owner}/${opts.repo}${path}`, {
    method,
    headers: { ...githubHeaders(opts.token), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new PullRequestError(res.status, `GitHub ${method} ${path.split("?")[0]} failed (${res.status}): ${detail.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export async function openDraftPullRequest(opts: OpenPullRequestOptions): Promise<OpenedPullRequest> {
  if (opts.files.length === 0) throw new PullRequestError(422, "no changes to commit");

  const base = await call<{ tree?: { sha?: string } }>(opts, "GET", `/git/commits/${opts.baseCommit}`);
  const baseTree = base.tree?.sha;
  if (!baseTree) throw new PullRequestError(502, "GitHub returned the base commit without a tree");

  // Inline content creates each blob as part of the tree; `sha: null` deletes a path.
  const tree = await call<{ sha: string }>(opts, "POST", "/git/trees", {
    base_tree: baseTree,
    tree: opts.files.map((f) =>
      f.status === "deleted"
        ? { path: f.path, mode: "100644", type: "blob", sha: null }
        : { path: f.path, mode: f.mode, type: "blob", content: f.content }
    ),
  });

  const commit = await call<{ sha: string }>(opts, "POST", "/git/commits", {
    message: opts.commitMessage,
    tree: tree.sha,
    parents: [opts.baseCommit],
  });

  // Creating (never updating) the ref: a 422 here means the branch exists, and it's left alone.
  await call(opts, "POST", "/git/refs", { ref: `refs/heads/${opts.branch}`, sha: commit.sha });

  const pr = await call<{ number: number; html_url: string }>(opts, "POST", "/pulls", {
    title: opts.title,
    head: opts.branch,
    base: opts.base,
    body: opts.body,
    draft: true,
  });

  return { number: pr.number, url: pr.html_url, branch: opts.branch, commitSha: commit.sha };
}

/** Text from an issue or the agent can go into a title, but mustn't ping anyone. */
export function noMentions(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9])/g, "@​");
}

/** A fenced block that text from the agent can't close early: the fence is longer than any backtick run in it. */
function fenced(text: string): string[] {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return [`${fence}text`, text, fence];
}

/**
 * What red-green found: a section of the PR body, or of the issue comment when it failed (a failed
 * check opens no PR). The reason and the command can hold text the agent wrote.
 */
export function describeRedGreen(r: RedGreenReport): string[] {
  const draft = "It's a draft: review it as you would a stranger's PR.";
  if (r.result === "unverified") {
    return [`**Unverified.** Gantry couldn't check this change. ${draft} Why:`, "", ...fenced(r.reason ?? "unknown")];
  }
  const retries = `${r.fixRetries} ${r.fixRetries === 1 ? "retry" : "retries"}`;
  const headline =
    r.result === "passed"
      ? `**Red-green passed.** The new test fails on the base commit. With this change, it and the full test command pass (${retries}). ` +
        `Gantry can't tell whether the test really reproduces the issue. ${draft}`
      : r.redTestCommand !== null
        ? `**Red-green failed.** The new test fails on the base commit, but the change doesn't pass: ${r.reason} (${retries}).`
        : "**Red-green failed.** Gantry has no test that shows the change works:";
  if (r.redTestCommand === null) return [headline, "", ...fenced(r.reason ?? "unknown")];
  const lines = [headline, "", `Red test (exit ${r.redExitCode} on the base commit):`, "", ...fenced([r.redTestCommand, ...r.redTestFiles].join("\n"))];
  if (r.redTestModified) lines.push("", "The agent changed the red test after submitting it. Gantry put the submitted version back.");
  return lines;
}

/** `gantry/issue-12-20261129t025512`: one new branch per run, so a re-run never touches an old PR's branch. */
export function branchName(issueNumber: number, startedAt: Date): string {
  const stamp = startedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").toLowerCase();
  return `gantry/issue-${issueNumber}-${stamp}`;
}
