/**
 * Reads what the agent changed in the sandbox's checkout, file by file, so the Worker can
 * commit it through the GitHub API (src/pullRequest.ts). The installation token never goes
 * into the sandbox: the sandbox runs code the agent wrote, from an issue anyone can open.
 *
 * Everything here comes from the sandbox, so it's untrusted. A change Gantry can't commit
 * faithfully as text (a symlink, a submodule, a binary or oversized file, an odd path) is
 * reported as a problem rather than skipped, so a PR never silently leaves part of the work out.
 */

/** Same as DIFF_COMMAND's first half: new files show up in the diff, as additions. */
export const RAW_DIFF_COMMAND =
  "git add --all --intent-to-add && git -c core.quotePath=false diff HEAD --raw --no-renames";
export const NUMSTAT_COMMAND = "git -c core.quotePath=false diff HEAD --numstat --no-renames";
export const HEAD_COMMAND = "git rev-parse HEAD";

/** Each changed file is one /file/read call, so this keeps a run well inside the Worker's subrequest limit. */
export const MAX_CHANGED_FILES = 300;

export type FileMode = "100644" | "100755";

export type ChangedFile =
  | { path: string; status: "added" | "modified"; mode: FileMode; content: string }
  | { path: string; status: "deleted" };

export interface WorkspaceChanges {
  files: ChangedFile[];
  /** Why these changes can't become a commit as they are. Empty means they can. */
  problems: string[];
}

interface ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

export interface WorkspaceReader {
  exec: (command: string) => Promise<ExecResult>;
  /** /file/read: null for a missing file. */
  readFile: (path: string) => Promise<{ content: string; truncated: boolean } | null>;
}

/** Paths the factory won't commit, whatever the agent did. */
export function refusedPathReason(path: string): string | null {
  if (path.length === 0 || path.length > 1024) return "path is empty or too long";
  if (path.startsWith("/") || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return "path isn't a plain relative path";
  }
  if (path === ".git" || path.startsWith(".git/")) return "path is inside .git";
  // The App has no Workflows permission, so GitHub would refuse the commit anyway. A workflow is
  // also code that runs in the target repo's CI with its secrets, so a person writes those.
  if (path.startsWith(".github/workflows/")) return "Gantry doesn't change GitHub Actions workflows";
  return null;
}

/** One line of `git diff --raw`: `:oldmode newmode oldsha newsha status\tpath`. */
const RAW_LINE_RE = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*\t(.+)$/;

export function parseRawDiff(stdout: string): { entries: Array<{ path: string; status: string; mode: string }>; problems: string[] } {
  const entries: Array<{ path: string; status: string; mode: string }> = [];
  const problems: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const m = line.match(RAW_LINE_RE);
    if (!m) {
      problems.push(`couldn't read the diff line ${JSON.stringify(line.slice(0, 200))}`);
      continue;
    }
    const [, oldMode, newMode, status, path] = m;
    // With core.quotePath=false git still quotes paths that hold control characters, quotes or
    // backslashes. Those are rare in real repos and easy to get wrong, so they're refused.
    if (path.startsWith('"')) {
      problems.push(`${path}: the path has characters Gantry won't commit`);
      continue;
    }
    entries.push({ path, status, mode: status === "D" ? oldMode : newMode });
  }
  return { entries, problems };
}

/** Paths `git diff --numstat` reports as binary (`-\t-\tpath`). */
export function parseBinaryPaths(stdout: string): Set<string> {
  const binary = new Set<string>();
  for (const line of stdout.split("\n")) {
    const m = line.match(/^-\t-\t(.+)$/);
    if (m) binary.add(m[1]);
  }
  return binary;
}

export async function collectWorkspaceChanges(
  reader: WorkspaceReader,
  baseCommit: string | null
): Promise<WorkspaceChanges> {
  const problems: string[] = [];
  const files: ChangedFile[] = [];

  if (baseCommit) {
    const head = await reader.exec(HEAD_COMMAND);
    if (head.exit_code !== 0 || head.stdout.trim() !== baseCommit) {
      // The patch and the PR are both "the checkout's working tree against HEAD", so a commit the
      // agent made itself would be missing from both.
      problems.push("the agent made its own git commits; Gantry only opens PRs from uncommitted changes");
      return { files, problems };
    }
  }

  const raw = await reader.exec(RAW_DIFF_COMMAND);
  if (raw.exit_code !== 0) {
    problems.push(`git diff failed (exit ${raw.exit_code})`);
    return { files, problems };
  }
  const parsed = parseRawDiff(raw.stdout);
  problems.push(...parsed.problems);
  if (parsed.entries.length > MAX_CHANGED_FILES) {
    problems.push(`the agent changed ${parsed.entries.length} files; Gantry opens PRs of at most ${MAX_CHANGED_FILES}`);
    return { files, problems };
  }

  const numstat = await reader.exec(NUMSTAT_COMMAND);
  const binary = numstat.exit_code === 0 ? parseBinaryPaths(numstat.stdout) : new Set<string>();

  for (const { path, status, mode } of parsed.entries) {
    const refused = refusedPathReason(path);
    if (refused) {
      problems.push(`${path}: ${refused}`);
      continue;
    }
    if (status === "D") {
      files.push({ path, status: "deleted" });
      continue;
    }
    if (status !== "A" && status !== "M") {
      // T (type change) and the rest: a file became a symlink, or the like.
      problems.push(`${path}: change type ${status} isn't supported`);
      continue;
    }
    if (mode === "120000") {
      // /file/read follows links, so the "content" would be whatever the link points at.
      problems.push(`${path}: Gantry doesn't commit symlinks`);
      continue;
    }
    if (mode === "160000") {
      problems.push(`${path}: Gantry doesn't change submodules`);
      continue;
    }
    if (mode !== "100644" && mode !== "100755") {
      problems.push(`${path}: unexpected file mode ${mode}`);
      continue;
    }
    if (binary.has(path)) {
      problems.push(`${path}: Gantry doesn't commit binary files`);
      continue;
    }
    const read = await reader.readFile(path);
    if (!read) {
      problems.push(`${path}: couldn't read it from the sandbox`);
      continue;
    }
    if (read.truncated) {
      problems.push(`${path}: the file is larger than the sandbox will read (1 MiB)`);
      continue;
    }
    if (read.content.includes("�")) {
      // The sandbox turns bytes that aren't UTF-8 into U+FFFD; committing that would corrupt the file.
      problems.push(`${path}: the file isn't valid UTF-8 text`);
      continue;
    }
    files.push({ path, status: status === "A" ? "added" : "modified", mode, content: read.content });
  }

  return { files, problems };
}
