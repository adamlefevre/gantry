import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import { Miniflare } from "miniflare";
import esbuild from "esbuild";
import { MockModalServer } from "./mock-modal-server";
import { MockGitHubServer } from "./mock-github-server";
import { MockAnthropicServer } from "./mock-anthropic-server";

/**
 * Rollout step 3 end to end, offline: a signed issues.labeled delivery starts a task, and the
 * task's changes come back as a draft PR, through the mock GitHub App and Git Data API.
 */

const SECRET = "webhook-secret";
const APP_ID = "4242";
const INSTALLATION = 77;
const REPO = "octo/lakehouse";
const REPO_URL = `https://github.com/${REPO}`;

let mf: Miniflare;
let workerScript: string;
let modal: MockModalServer;
let github: MockGitHubServer;
let anthropic: MockAnthropicServer;
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

function bindings(extra: Record<string, string> = {}) {
  return {
    MODAL_SANDBOX_URL: modal.url,
    AGENT_SANDBOX_TOKEN: "mock-token",
    AI_GATEWAY_API_KEY: "mock-key",
    ANTHROPIC_BASE_URL: anthropic.url,
    GITHUB_API_URL: github.url,
    GANTRY_API_TOKEN: "api-token",
    GANTRY_ALLOWED_REPOS: REPO,
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    GITHUB_WEBHOOK_SECRET: SECRET,
    ...extra,
  };
}

function miniflare(b: Record<string, string>) {
  return new Miniflare({
    modules: true,
    compatibilityDate: "2026-03-01",
    compatibilityFlags: ["nodejs_compat"],
    script: workerScript,
    durableObjects: { TASK_COORDINATOR: { className: "TaskCoordinator", useSQLite: true } },
    r2Buckets: ["GANTRY_BUCKET"],
    bindings: b,
  });
}

beforeAll(async () => {
  modal = new MockModalServer();
  await modal.start();
  github = new MockGitHubServer();
  await github.start();
  anthropic = new MockAnthropicServer();
  await anthropic.start();
  github.appId = APP_ID;
  github.appPublicKey = publicKey;
  github.installations.set(INSTALLATION, [REPO]);
  modal.repoFiles.set(REPO_URL, {
    "src/count.py": "def count(xs):\n    return len(xs) + 1\n",
    "old.txt": "bye\n",
  });

  const build = await esbuild.build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    write: false,
    external: ["cloudflare:workers"],
    target: "es2022",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
  });
  workerScript = build.outputFiles[0].text;
  mf = miniflare(bindings());
  await mf.ready;
});

afterAll(async () => {
  await mf?.dispose();
  await modal?.stop();
  await github?.stop();
  await anthropic?.stop();
});

function labeled(issue: number, over: { label?: string; action?: string; state?: string; repo?: string; installation?: number } = {}) {
  const [owner, name] = (over.repo ?? REPO).split("/");
  return {
    action: over.action ?? "labeled",
    label: { name: over.label ?? "ready-for-agent" },
    issue: { number: issue, state: over.state ?? "open", title: `Issue ${issue}` },
    repository: { name, full_name: `${owner}/${name}`, owner: { login: owner }, default_branch: "main" },
    installation: { id: over.installation ?? INSTALLATION },
    sender: { login: "maintainer", type: "User" },
  };
}

let deliveries = 0;
function deliver(
  payload: unknown,
  opts: { event?: string; delivery?: string; secret?: string; signature?: string | null; on?: Miniflare } = {}
) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GitHub-Event": opts.event ?? "issues",
    "X-GitHub-Delivery": opts.delivery ?? `delivery-${++deliveries}`,
  };
  const signature =
    opts.signature !== undefined
      ? opts.signature
      : "sha256=" + crypto.createHmac("sha256", opts.secret ?? SECRET).update(body).digest("hex");
  if (signature !== null) headers["X-Hub-Signature-256"] = signature;
  return (opts.on ?? mf).dispatchFetch("http://localhost/webhooks/github", { method: "POST", headers, body });
}

function seedIssue(n: number, marker: string, labels: string[] = []) {
  github.issues.set(`${REPO}#${n}`, {
    title: `Issue ${n}`,
    body: `${marker} Fix the count.`,
    html_url: `${REPO_URL}/issues/${n}`,
    updated_at: "2026-11-29T00:00:00Z",
    labels: labels.map((name) => ({ name })),
  });
}

async function taskOf(n: number) {
  const ns = await mf.getDurableObjectNamespace("TASK_COORDINATOR");
  const stub = ns.get(ns.idFromName(`gh-octo-lakehouse-${n}`));
  return ((await (await stub.fetch("http://do/status")).json()) as { task: any }).task;
}

async function waitForTask(n: number) {
  const deadline = Date.now() + 15_000;
  let task: any = null;
  while (Date.now() < deadline) {
    task = await taskOf(n);
    if (task && (task.status === "RESOLVED" || task.status === "FAILED")) return task;
    await new Promise((r) => setTimeout(r, 100));
  }
  return task;
}

const sessionsFor = (n: number) => [...modal.sessions.values()].filter((s) => s.taskId === `gh-octo-lakehouse-${n}`);

describe("GitHub webhook: who may call it", () => {
  it("answers GitHub's ping", async () => {
    const res = await deliver({ zen: "Keep it logically awesome." }, { event: "ping" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("refuses a delivery with no signature, or one signed with another secret", async () => {
    for (const opts of [{ signature: null }, { secret: "guess" }, { signature: "sha256=" + "0".repeat(64) }]) {
      const res = await deliver(labeled(1), opts);
      expect(res.status).toBe(401);
    }
    expect(await taskOf(1)).toBeNull();
  });

  it("fails closed when the App isn't configured", async () => {
    const bare = miniflare(bindings({ GITHUB_WEBHOOK_SECRET: "", GITHUB_APP_PRIVATE_KEY: "" }));
    try {
      const res = await deliver(labeled(2), { on: bare });
      expect(res.status).toBe(503);
    } finally {
      await bare.dispose();
    }
  });

  it("doesn't need, or take, the /api bearer token", async () => {
    const res = await mf.dispatchFetch("http://localhost/webhooks/github", { method: "GET" });
    expect(res.status).toBe(405);
  });
});

describe("GitHub webhook: which events start a task", () => {
  it.each([
    ["another label", labeled(3, { label: "bug" }), "issues", /not the trigger label/],
    ["an unlabel", labeled(3, { action: "unlabeled" }), "issues", /issues.unlabeled/],
    ["a closed issue", labeled(3, { state: "closed" }), "issues", /closed/],
    ["another event", labeled(3), "push", /event push/],
  ])("ignores %s", async (_name, payload, event, reason) => {
    const res = await deliver(payload, { event });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ignored: string }).ignored).toMatch(reason);
    expect(await taskOf(3)).toBeNull();
  });

  it("matches the trigger label without regard to case", async () => {
    // No such issue on the mock: the start fails after the label check, which is the point here.
    const res = await deliver(labeled(4, { label: "Ready-For-Agent" }));
    expect(res.status).toBe(404);
  });

  it("refuses a repo that isn't on the allowlist, before calling GitHub", async () => {
    const before = github.requests.length;
    const res = await deliver(labeled(5, { repo: "octo/other" }));
    expect(res.status).toBe(403);
    expect(github.requests.length).toBe(before);
  });

  it("says so when the App isn't installed on the repo, and lets a redelivery retry", async () => {
    seedIssue(6, "[wh-not-installed]");
    const res = await deliver(labeled(6, { installation: 999 }), { delivery: "retry-me" });
    expect(res.status).toBe(404);
    expect(await taskOf(6)).toBeNull();
    // The same delivery, once the App is installed: not treated as a duplicate.
    github.installations.set(999, [REPO]);
    const again = await deliver(labeled(6, { installation: 999 }), { delivery: "retry-me" });
    expect(again.status).toBe(202);
    expect((await waitForTask(6)).status).toBe("RESOLVED");
  });
});

describe("GitHub webhook: label to draft PR", () => {
  it("runs the issue and opens a draft PR with every change, using narrow App tokens", async () => {
    const marker = "[wh-happy]";
    seedIssue(10, marker);
    anthropic.script(marker, [
      { toolCalls: [{ name: "readFile", args: { path: "src/count.py" } }] },
      { toolCalls: [{ name: "editFile", args: { path: "src/count.py", edits: [{ oldText: "len(xs) + 1", newText: "len(xs)" }] } }] },
      { toolCalls: [{ name: "writeFile", args: { path: "tests/test_count.py", content: "def test_count():\n    assert True\n" } }] },
      { toolCalls: [{ name: "runCommand", args: { command: "rm old.txt" } }] },
      { text: "Fixed the off-by-one." },
    ]);
    const tokensBefore = github.tokens.length;

    const res = await deliver(labeled(10), { delivery: "happy-1" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: true, taskId: "gh-octo-lakehouse-10" });

    const task = await waitForTask(10);
    expect(task.status).toBe("RESOLVED");
    expect(task.trigger).toBe("github_label");
    expect(task.webhook_delivery_id).toBe("happy-1");
    expect(task.installation_id).toBe(INSTALLATION);
    expect(task.ref).toBe("main");
    expect(task.pr_error).toBeNull();

    // Two tokens, each for this repo only: one to read the issue, one to push and open the PR.
    const tokens = github.tokens.slice(tokensBefore);
    expect(tokens.map((t) => [t.repositories, t.permissions])).toEqual([
      [[REPO], { issues: "read", metadata: "read" }],
      [[REPO], { contents: "write", pull_requests: "write", metadata: "read" }],
    ]);
    const issueFetch = github.requests.find((r) => r.path === `/repos/${REPO}/issues/10`);
    expect(issueFetch?.headers.authorization).toBe(`Bearer ${tokens[0].token}`);

    // No token, key or secret ever reached the sandbox.
    const sandboxCalls = modal.requests.filter((r) => r.body.taskId === task.id || sessionsFor(10).some((s) => s.id === r.body.sessionId));
    expect(sandboxCalls.length).toBeGreaterThan(5);
    expect(JSON.stringify(sandboxCalls)).not.toMatch(/ghs_|PRIVATE KEY|webhook-secret/);

    const tree = github.trees.at(-1)!;
    expect(tree.body.base_tree).toBe(`basetree${MockModalServer.COMMIT.slice(0, 32)}`);
    expect(tree.body.tree).toEqual(
      expect.arrayContaining([
        { path: "src/count.py", mode: "100644", type: "blob", content: "def count(xs):\n    return len(xs)\n" },
        { path: "tests/test_count.py", mode: "100644", type: "blob", content: "def test_count():\n    assert True\n" },
        { path: "old.txt", mode: "100644", type: "blob", sha: null },
      ])
    );
    expect(tree.body.tree).toHaveLength(3);

    const commit = github.commits.at(-1)!;
    expect(commit.body.parents).toEqual([MockModalServer.COMMIT]);
    expect(commit.body.tree).toBe(tree.sha);
    expect(commit.body.message).toMatch(/^Resolve #10: Issue 10\n\nWritten by Gantry, task gh-octo-lakehouse-10\./);

    const pr = github.pulls.at(-1)!;
    expect(pr.body).toMatchObject({ title: "Resolve #10: Issue 10", base: "main", draft: true });
    expect(pr.body.head).toMatch(/^gantry\/issue-10-\d{8}t\d{6}$/);
    expect(github.refs.get(`${REPO}:refs/heads/${pr.body.head}`)).toBe(commit.sha);
    expect(pr.body.body).toMatch(/^Fixes #10\n/);
    expect(pr.body.body).toContain("`src/count.py` (modified)");
    expect(pr.body.body).toContain("`old.txt` (deleted)");
    expect(pr.body.body).toContain("**Unverified.**");
    expect(pr.body.body).toContain("the repo has no test command in .gantry.yml");
    expect(task.pr_number).toBe(pr.number);
    expect(task.pr_url).toBe(`https://github.com/${REPO}/pull/${pr.number}`);
    expect(task.pr_branch).toBe(pr.body.head);
  });

  it("says in the draft PR, the task row and telemetry that red-green passed", async () => {
    const marker = "[wh-red-green]";
    seedIssue(16, marker);
    const files = modal.repoFiles.get(REPO_URL)!;
    modal.repoFiles.set(REPO_URL, { ...files, ".gantry.yml": "test: pytest wh-suite\n" });
    modal.commandResults.set("pytest wh-red", (s) => ({ exit_code: s.files.get("src/count.py")?.includes("+ 1") === false ? 0 : 1 }));
    modal.commandResults.set("pytest wh-suite", { exit_code: 0 });
    anthropic.script(marker, [
      { toolCalls: [{ name: "writeFile", args: { path: "tests/test_count.py", content: "assert count([]) == 0\n" } }] },
      { toolCalls: [{ name: "submitRedTest", args: { testFiles: ["tests/test_count.py"], testCommand: "pytest wh-red" } }] },
      { toolCalls: [{ name: "readFile", args: { path: "src/count.py" } }] },
      { toolCalls: [{ name: "editFile", args: { path: "src/count.py", edits: [{ oldText: "len(xs) + 1", newText: "len(xs)" }] } }] },
      { text: "Fixed." },
    ]);
    try {
      await deliver(labeled(16));
      const task = await waitForTask(16);
      expect(task).toMatchObject({ status: "RESOLVED", pr_error: null });
      expect(JSON.parse(task.red_green)).toMatchObject({ result: "passed", redExitCode: 1, greenExitCode: 0, suiteExitCode: 0 });

      const pr = github.pulls.at(-1)!;
      expect(pr.body.draft).toBe(true);
      expect(pr.body.body).toMatch(/^Fixes #16\n/);
      expect(pr.body.body).toContain("**Red-green passed.**");
      expect(pr.body.body).toContain("| Verification | red-green passed |");
      expect(pr.body.body).toContain("pytest wh-red\ntests/test_count.py");

      const bucket = await mf.getR2Bucket("GANTRY_BUCKET");
      const { objects } = await bucket.list({ prefix: "telemetry/" });
      const key = objects.map((o) => o.key).find((k) => k.endsWith(`/${task.id}.json`))!;
      const record = (await (await bucket.get(key))!.json()) as any;
      // v1 keeps `verification` to its two values; the outcome is the added field.
      expect(record.verification).toBe("pending");
      expect(record.redGreen).toEqual(JSON.parse(task.red_green));
    } finally {
      modal.repoFiles.set(REPO_URL, files);
    }
  });

  describe("when red-green fails", () => {
    const files = { "src/count.py": "def count(xs):\n    return len(xs) + 1\n" };
    let original: Record<string, string>;
    beforeAll(() => {
      original = modal.repoFiles.get(REPO_URL)!;
      modal.repoFiles.set(REPO_URL, { ...files, ".gantry.yml": "test: pytest wh-suite\n" });
      modal.commandResults.set("pytest wh-never", { exit_code: 1 });
    });
    afterAll(() => void modal.repoFiles.set(REPO_URL, original));

    const badFix = [
      { toolCalls: [{ name: "writeFile", args: { path: "tests/test_count.py", content: "assert False\n" } }] },
      { toolCalls: [{ name: "submitRedTest", args: { testFiles: ["tests/test_count.py"], testCommand: "pytest wh-never" } }] },
    ];

    it("opens no PR, says why on the issue, and swaps the trigger label for ready-for-human", async () => {
      seedIssue(17, "[wh-rg-failed]");
      anthropic.script("[wh-rg-failed]", badFix);
      const [pulls, trees, tokens] = [github.pulls.length, github.trees.length, github.tokens.length];
      await deliver(labeled(17));
      const task = await waitForTask(17);
      expect(task).toMatchObject({ status: "FAILED", pr_url: null, error: null });
      expect(task.pr_error).toBe("no PR opened: red-green failed: the red test still fails (exit 1)");
      expect([github.pulls.length, github.trees.length]).toEqual([pulls, trees]);

      const writes = github.issueWrites.filter((w) => w.issue === 17);
      expect(writes.map((w) => w.call)).toEqual(["POST /comments", "POST /labels", "DELETE /labels/ready-for-agent"]);
      expect(writes[0].body.body).toContain("**Red-green failed.**");
      expect(writes[0].body.body).toContain("pytest wh-never");
      expect(writes[1].body).toEqual({ labels: ["ready-for-human"] });
      // No token that can write code or PRs is minted for a run that opens none.
      expect(github.tokens.slice(tokens).map((t) => t.permissions)).toEqual([
        { issues: "read", metadata: "read" },
        { issues: "write", metadata: "read" },
      ]);
    });

    it("keeps the reason on the task when it can't update the issue", async () => {
      seedIssue(18, "[wh-rg-no-perm]");
      anthropic.script("[wh-rg-no-perm]", badFix);
      github.failRoutes.set(`POST /repos/${REPO}/issues/18/comments`, 403);
      try {
        await deliver(labeled(18));
        const task = await waitForTask(18);
        expect(task.status).toBe("FAILED");
        expect(task.pr_error).toMatch(/red test still fails.*couldn't update the issue.*403/);
      } finally {
        github.failRoutes.clear();
      }
    });

    it("doesn't let an issue labeled bug end with no test", async () => {
      seedIssue(19, "[wh-bug]", ["Bug", "ready-for-agent"]);
      anthropic.script("[wh-bug]", [
        { toolCalls: [{ name: "noTestApplicable", args: { reason: "too hard" } }] },
        { toolCalls: [{ name: "writeFile", args: { path: "x.txt", content: "x\n" } }] },
      ]);
      const pulls = github.pulls.length;
      await deliver(labeled(19));
      const task = await waitForTask(19);
      expect(task.status).toBe("FAILED");
      expect(JSON.parse(task.red_green)).toMatchObject({ result: "failed", redTestCommand: null, reason: expect.stringMatching(/labeled bug.*never submitted/) });
      expect(github.pulls.length).toBe(pulls);
      expect(github.issueWrites.filter((w) => w.issue === 19)).toHaveLength(3);
    });

    it("still opens an unverified draft when no test applies to an issue that isn't a bug", async () => {
      seedIssue(20, "[wh-docs]", ["documentation"]);
      anthropic.script("[wh-docs]", [
        { toolCalls: [{ name: "noTestApplicable", args: { reason: "docs only" } }] },
        { toolCalls: [{ name: "writeFile", args: { path: "x.txt", content: "x\n" } }] },
      ]);
      await deliver(labeled(20));
      const task = await waitForTask(20);
      expect(task.status).toBe("RESOLVED");
      expect(github.pulls.at(-1)!.body).toMatchObject({ draft: true, body: expect.stringContaining("**Unverified.**") });
      expect(github.issueWrites.filter((w) => w.issue === 20)).toEqual([]);
    });
  });

  it("ignores a redelivery of a delivery it already handled", async () => {
    const res = await deliver(labeled(10), { delivery: "happy-1" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ignored: string }).ignored).toMatch(/already handled/);
    expect(sessionsFor(10)).toHaveLength(1);
  });

  it("starts one run when two deliveries for an issue arrive together", async () => {
    seedIssue(11, "[wh-twice]");
    const [a, b] = await Promise.all([deliver(labeled(11)), deliver(labeled(11))]);
    expect([a.status, b.status].sort()).toEqual([200, 202]);
    expect((await waitForTask(11)).status).toBe("RESOLVED");
    expect(sessionsFor(11)).toHaveLength(1);
  });

  it("opens no PR when the agent changed nothing", async () => {
    seedIssue(12, "[wh-nothing]");
    const pullsBefore = github.pulls.length;
    await deliver(labeled(12));
    const task = await waitForTask(12);
    expect(task.status).toBe("RESOLVED");
    expect(task.pr_url).toBeNull();
    expect(task.pr_error).toMatch(/made no changes/);
    expect(github.pulls.length).toBe(pullsBefore);
  });

  it("refuses to commit a workflow change, and fails the task", async () => {
    const marker = "[wh-workflow]";
    seedIssue(13, marker);
    anthropic.script(marker, [
      { toolCalls: [{ name: "writeFile", args: { path: ".github/workflows/ci.yml", content: "on: push\n" } }] },
      { text: "Added CI." },
    ]);
    const treesBefore = github.trees.length;
    await deliver(labeled(13));
    const task = await waitForTask(13);
    expect(task.status).toBe("FAILED");
    expect(task.pr_error).toMatch(/workflows/);
    expect(github.trees.length).toBe(treesBefore);
  });

  it("fails the task, with the reason, when GitHub refuses the PR", async () => {
    const marker = "[wh-pr-refused]";
    seedIssue(14, marker);
    anthropic.script(marker, [
      { toolCalls: [{ name: "writeFile", args: { path: "NOTES.md", content: "notes\n" } }] },
      { text: "Done." },
    ]);
    github.failRoutes.set(`POST /repos/${REPO}/pulls`, 422);
    try {
      await deliver(labeled(14));
      const task = await waitForTask(14);
      expect(task.status).toBe("FAILED");
      expect(task.pr_error).toMatch(/POST \/pulls failed \(422\)/);
    } finally {
      github.failRoutes.clear();
    }
  });

  it("never opens a PR for a task started through /api, whatever its body says", async () => {
    const marker = "[api-smuggle]";
    seedIssue(15, marker);
    anthropic.script(marker, [
      { toolCalls: [{ name: "writeFile", args: { path: "x.txt", content: "x\n" } }] },
      { text: "Done." },
    ]);
    const tokensBefore = github.tokens.length;
    const pullsBefore = github.pulls.length;
    const res = await mf.dispatchFetch("http://localhost/api/tasks/gh-octo-lakehouse-15/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer api-token" },
      body: JSON.stringify({ repo: REPO, issue: 15, installationId: INSTALLATION, pr: { base: "main" }, deliveryId: "x" }),
    });
    expect(res.status).toBe(200);
    const task = await waitForTask(15);
    expect(task.status).toBe("RESOLVED");
    expect(task.trigger).toBe("api");
    expect(task.pr_url).toBeNull();
    expect(github.tokens.length).toBe(tokensBefore);
    expect(github.pulls.length).toBe(pullsBefore);
  });
});
