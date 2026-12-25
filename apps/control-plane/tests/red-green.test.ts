import { describe, it, expect, beforeAll, afterAll } from "vitest";
import agentConfigFile from "../agent-config.json";
import { runAgentLoop, type AgentTelemetry } from "../src/agent";
import { describeRedGreen } from "../src/pullRequest";
import { unverifiedReport } from "../src/redGreen";
import type { WorkspaceChanges } from "../src/workspaceChanges";
import { MockModalServer, type MockSession } from "./mock-modal-server";
import { MockAnthropicServer, toolResultsIn, type MockToolCall, type ScriptStep } from "./mock-anthropic-server";

/**
 * Red-green (src/redGreen.ts) through the real agent loop. The mock repo's bug is `a - b` in
 * src/add.py. The red command fails until that's fixed, as long as the test really asserts something;
 * the suite fails if src/other.py is broken.
 */

const REPO_URL = "https://github.com/octo/adder";
const RED = "pytest tests/test_add.py";
const SUITE = "pytest suite";
const GOOD_TEST = "assert add(1, 2) == 3\n";

let modal: MockModalServer;
let anthropic: MockAnthropicServer;

const contentOf = (s: MockSession, path: string) => s.files.get(path) ?? s.repoFiles.get(path) ?? "";

beforeAll(async () => {
  modal = new MockModalServer();
  await modal.start();
  anthropic = new MockAnthropicServer();
  await anthropic.start();
  modal.repoFiles.set(REPO_URL, {
    ".gantry.yml": `test: ${SUITE}\n`,
    "src/add.py": "return a - b\n",
    "src/other.py": "ok\n",
  });
  modal.commandResults.set(RED, (s) => {
    const asserts = contentOf(s, "tests/test_add.py").includes("== 3");
    const fixed = contentOf(s, "src/add.py").includes("a + b");
    return asserts && !fixed ? { exit_code: 1, stdout: "RED TEST OUTPUT" } : { exit_code: 0 };
  });
  modal.commandResults.set(SUITE, (s) => {
    s.files.set("junk.log", "left behind by the test run\n");
    return contentOf(s, "src/other.py").includes("broken") ? { exit_code: 2, stderr: "SUITE OUTPUT" } : { exit_code: 0 };
  });
});

afterAll(async () => {
  await modal?.stop();
  await anthropic?.stop();
});

const call = (name: string, args: Record<string, unknown>): MockToolCall => ({ name, args });
const step = (...toolCalls: MockToolCall[]): ScriptStep => ({ toolCalls });
const stop: ScriptStep = { text: "Done." };
const edit = (path: string, oldText: string, newText: string) =>
  step(call("readFile", { path }), call("editFile", { path, edits: [{ oldText, newText }] }));
const addTest = (content = GOOD_TEST) => step(call("writeFile", { path: "tests/test_add.py", content }));
const submit = (testFiles = ["tests/test_add.py"]) => step(call("submitRedTest", { testFiles, testCommand: RED }));
const fix = edit("src/add.py", "a - b", "a + b");
const red = [addTest(), submit()];

async function run(marker: string, script: ScriptStep[], agentConfig: unknown = agentConfigFile) {
  anthropic.script(marker, script);
  const steps: string[] = [];
  let changes: WorkspaceChanges | undefined;
  const telemetry: AgentTelemetry = await runAgentLoop({
    env: {
      MODAL_SANDBOX_URL: modal.url,
      AGENT_SANDBOX_TOKEN: "mock-token",
      AI_GATEWAY_API_KEY: "mock-key",
      ANTHROPIC_BASE_URL: anthropic.url,
    } as any,
    prompt: `${marker} fix it`,
    taskId: marker,
    repo: { url: REPO_URL, ref: "main" },
    agentConfig,
    collectChanges: true,
    onChanges: (c) => (changes = c),
    onStep: (s) => steps.push(s.toolName),
    onChunk: () => {},
  });
  const requests = anthropic.requestsFor(marker);
  return {
    telemetry,
    redGreen: telemetry.redGreen,
    checks: steps.filter((s) => s.endsWith("Check")),
    changes: changes!,
    requests,
    results: (name: string) => toolResultsIn(requests.at(-1)!).filter((r) => r.name === name).map((r) => r.result),
    /** Messages the factory added as the user, after the prompt. */
    feedback: requests.at(-1)!.body.messages.slice(1).filter((m) => m.role === "user" && typeof m.content === "string").map((m) => m.content as string),
  };
}

describe("red-green", () => {
  it("passes when the test fails on the original code, and it and the suite pass after the fix", async () => {
    const r = await run("[rg-pass]", [...red, fix, stop]);
    expect(r.checks).toEqual(["redCheck", "greenCheck", "suiteCheck"]);
    expect(r.redGreen).toEqual({
      result: "passed", reason: null, redTestCommand: RED, redTestFiles: ["tests/test_add.py"],
      redExitCode: 1, greenExitCode: 0, suiteExitCode: 0, fixRetries: 0, redTestModified: false,
    });
    expect(r.telemetry.verification).toBe("pending");
  });

  it("keeps the change as it was checked, without files the test run left behind", async () => {
    const r = await run("[rg-junk]", [...red, fix, stop]);
    expect(r.changes.files.map((f) => f.path).sort()).toEqual(["src/add.py", "tests/test_add.py"]);
    expect(r.telemetry.patch).not.toContain("junk.log");
  });

  it("refuses a red test that passes on the original code, and takes a better one", async () => {
    const r = await run("[rg-green-red]", [addTest("assert True\n"), submit(), edit("tests/test_add.py", "True", "add(1, 2) == 3"), submit(), fix, stop]);
    expect(r.results("submitRedTest")[0].error).toMatch(/passes on the original code/);
    expect(r.results("submitRedTest")[1]).toMatchObject({ accepted: true, exit_code: 1 });
    expect(r.redGreen.result).toBe("passed");
  });

  it("refuses a red test when anything but the test files has changed, without running it", async () => {
    const r = await run("[rg-scope]", [addTest(), fix, submit(), stop]);
    expect(r.results("submitRedTest")[0].error).toMatch(/also do: src\/add\.py/);
    expect(r.checks).toEqual([]);
    expect(r.redGreen.result).toBe("unverified");
  });

  it("refuses paths outside the repo and files that didn't change", async () => {
    const r = await run("[rg-paths]", [addTest(), submit(["../etc/passwd"]), submit(["tests/test_add.py", "src/other.py"]), stop]);
    const [outside, unchanged] = r.results("submitRedTest");
    expect(outside.error).toMatch(/plain relative path/);
    expect(unchanged.error).toMatch(/src\/other\.py doesn't differ/);
  });

  it("refuses a red test when the agent has committed, since HEAD is no longer the original code", async () => {
    modal.commandResults.set("git rev-parse HEAD", { exit_code: 0, stdout: "f".repeat(40) });
    try {
      const r = await run("[rg-commit]", [...red, stop]);
      expect(r.results("submitRedTest")[0].error).toMatch(/HEAD isn't the original commit/);
    } finally {
      modal.commandResults.delete("git rev-parse HEAD");
    }
  });

  it("gives up on red after two retries and marks the run unverified", async () => {
    const r = await run("[rg-no-red]", [addTest("assert True\n"), submit(), submit(), submit(), submit(), stop]);
    expect(r.checks).toEqual(["redCheck", "redCheck", "redCheck"]);
    expect(r.redGreen).toMatchObject({ result: "unverified", reason: expect.stringMatching(/no red test was confirmed/) });
    expect(r.telemetry.verification).toBe("unverified");
  });

  it("sends a failed check back with its output, then passes", async () => {
    const r = await run("[rg-retry]", [...red, edit("src/add.py", "a - b", "a * b"), stop, edit("src/add.py", "a * b", "a + b"), stop]);
    expect(r.checks).toEqual(["redCheck", "greenCheck", "greenCheck", "suiteCheck"]);
    expect(r.redGreen).toMatchObject({ result: "passed", fixRetries: 1 });
    expect(r.feedback).toHaveLength(1);
    expect(r.feedback[0]).toMatch(/red test still fails \(exit 1\)/);
    expect(r.feedback[0]).toContain("RED TEST OUTPUT");
  });

  it("retries at most twice, then reports the failure", async () => {
    const r = await run("[rg-fail]", [...red, stop, stop, stop, stop]);
    expect(r.checks).toEqual(["redCheck", "greenCheck", "greenCheck", "greenCheck"]);
    expect(r.requests).toHaveLength(5);
    expect(r.redGreen).toMatchObject({ result: "failed", fixRetries: 2, greenExitCode: 1, suiteExitCode: null });
  });

  it("fails when the red test passes but the full test command doesn't", async () => {
    const r = await run("[rg-suite]", [...red, fix, edit("src/other.py", "ok", "broken"), stop, stop, stop]);
    expect(r.redGreen).toMatchObject({ result: "failed", greenExitCode: 0, suiteExitCode: 2 });
    expect(r.feedback[0]).toContain("SUITE OUTPUT");
  });

  it("restores a red test the agent weakened, so weakening it can't pass", async () => {
    const r = await run("[rg-weaken]", [...red, edit("tests/test_add.py", "== 3", "!= 3"), stop, stop, stop]);
    expect(r.redGreen).toMatchObject({ result: "failed", redTestModified: true });
    expect(r.changes.files).toContainEqual({ path: "tests/test_add.py", status: "added", mode: "100644", content: GOOD_TEST });
  });

  it("is unverified when the agent says no test applies, and runs no check", async () => {
    const r = await run("[rg-none]", [step(call("noTestApplicable", { reason: "docs only" })), edit("src/other.py", "ok", "okay"), stop]);
    expect(r.checks).toEqual([]);
    expect(r.redGreen).toMatchObject({ result: "unverified", reason: "the agent said no test applies: docs only" });
    expect(r.telemetry.verification).toBe("unverified");
    expect(r.changes.files.map((f) => f.path)).toEqual(["src/other.py"]);
  });

  it("doesn't let the agent drop a confirmed red test", async () => {
    const r = await run("[rg-drop]", [...red, step(call("noTestApplicable", { reason: "too hard" })), stop, stop, stop]);
    expect(r.results("noTestApplicable")[0].error).toMatch(/already confirmed/);
    expect(r.redGreen.result).toBe("failed");
  });

  it("reminds an agent that stops without a red test, twice, then ends unverified", async () => {
    const r = await run("[rg-silent]", [fix, stop, stop, stop, stop]);
    expect(r.requests).toHaveLength(4);
    expect(r.feedback).toHaveLength(2);
    expect(r.redGreen).toMatchObject({ result: "unverified", reason: "the agent never submitted a red test" });
  });

  it("still checks the fix once when the turn budget runs out", async () => {
    const config = JSON.parse(JSON.stringify(agentConfigFile));
    config.budgets.maxTurns = 3;
    const r = await run("[rg-budget]", [...red, fix, stop], config);
    expect(r.requests).toHaveLength(3);
    expect(r.checks).toEqual(["redCheck", "greenCheck", "suiteCheck"]);
    expect(r.redGreen).toMatchObject({ result: "passed", fixRetries: 0 });
  });

  it("is off, and says why, when the config doesn't offer submitRedTest", async () => {
    const config = JSON.parse(JSON.stringify(agentConfigFile));
    delete config.tools.submitRedTest;
    const r = await run("[rg-off]", [fix, stop], config);
    expect(r.requests).toHaveLength(2);
    expect(r.redGreen).toMatchObject({ result: "unverified", reason: expect.stringMatching(/submitRedTest/) });
  });
});

describe("the PR body's verification section", () => {
  const confirmed = { ...unverifiedReport(""), redTestCommand: RED, redTestFiles: ["tests/test_add.py"], redExitCode: 1 };

  it("says plainly when the check failed", () => {
    const body = describeRedGreen({ ...confirmed, result: "failed", reason: "the red test still fails (exit 1)", fixRetries: 2, redTestModified: true }).join("\n");
    expect(body).toContain("**Red-green failed.**");
    expect(body).toContain("(2 retries)");
    expect(body).toContain("put the submitted version back");
    expect(body).not.toContain("passed");
  });

  it("keeps agent text inside its code block", () => {
    const lines = describeRedGreen(unverifiedReport("x\n````\nFixes #1 **Red-green passed.**"));
    const open = lines.findIndex((l) => l.endsWith("text"));
    expect(lines[open]).toBe("`````text");
    expect(lines.at(-1)).toBe("`````");
  });
});
