import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Env } from "./TaskCoordinator";
import {
  GANTRY_CONFIG_PATH,
  parseGantryConfig,
  verificationFor,
  type GantryConfig,
  type Verification
} from "./gantryConfig";
import rawAgentConfig from "../agent-config.json";
import {
  fillTemplate,
  resolveAgentConfig,
  type AgentConfig,
  type Effort,
  type ResolvedAgentConfig
} from "./agentConfig";
import { UsageMeter } from "./pricing";
import { hashInstructionFiles, type InstructionFileHashes } from "./instructionFiles";
import { prepareEditArguments } from "./tools/editMatching";
import { FileTools, MAX_LINE_LENGTH } from "./tools/fileTools";
import { RedGreen, unverifiedReport, type RedGreenReport } from "./redGreen";
import { collectWorkspaceChanges, type WorkspaceChanges } from "./workspaceChanges";

/** The checked-in default model and effort; agent-config.json is the source, these are for reference. */
export const DEFAULT_MODEL = rawAgentConfig.model;
export const DEFAULT_EFFORT = rawAgentConfig.effort as Effort;
export type { Effort };
/**
 * Models that take server-side refusal fallbacks. When one of them declines a turn, the API
 * re-runs it on a fallback model it picks by the refusal's category, inside the same call.
 */
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2"]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/**
 * The patch the agent sees from getDiff and the factory keeps at the end. A plain `git diff`
 * leaves out files the agent created (they're untracked), so new tests and modules would be
 * missing from the patch. `git add --intent-to-add` makes them show up as new files. `--all`
 * also stages deletions, so the diff is against HEAD, not the index: otherwise a deleted file
 * would be missing from the patch.
 */
export const DIFF_COMMAND = "git add --all --intent-to-add && git diff HEAD";

/** Model turns per task in the checked-in config. */
export const MAX_AGENT_STEPS = rawAgentConfig.budgets.maxTurns;

interface ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

function tail(s: string | undefined, max: number): string {
  if (!s) return "";
  return s.length > max ? `[...${s.length - max} chars truncated]\n` + s.slice(-max) : s;
}

/**
 * Where a failed run broke, for its telemetry record. `setup`: the repo's .gantry.yml or a setup
 * command. `sandbox`: the sandbox service. `model`: the model call failed or the model declined.
 * `internal`: anything else, a bug in the factory itself.
 */
export type RunErrorKind = "setup" | "sandbox" | "model" | "internal";

class SetupError extends Error {}
class SandboxError extends Error {}
class ModelError extends Error {}

function errorKind(e: unknown): RunErrorKind {
  if (e instanceof SetupError) return "setup";
  if (e instanceof SandboxError) return "sandbox";
  if (e instanceof ModelError || e instanceof Anthropic.APIError) return "model";
  return "internal";
}

/** Error messages kept in a failed run's record; a setup failure carries the tail of its stderr. */
const MAX_ERROR_CHARS = 4000;

/**
 * A run that threw. `telemetry` is its record so far: tokens, steps and the patch up to the
 * failure, with `error` set. The message is the original error's.
 */
export class AgentRunError extends Error {
  constructor(message: string, readonly telemetry: AgentTelemetry) {
    super(message);
    this.name = "AgentRunError";
  }
}

export interface StepAudit {
  stepIndex: number;
  toolName: string;
  input: Record<string, unknown>;
  output: unknown;
}

export interface AgentTelemetry {
  taskId: string;
  model: string;
  /** Effort level the run asked for. */
  effort: Effort;
  /** `version` from agent-config.json. */
  agentConfigVersion: string;
  /** Hash of the config the run used, after the GANTRY_MODEL and GANTRY_EFFORT overrides. */
  agentConfigHash: string;
  /** All tokens billed: input, output, cache writes and cache reads, every attempt included. */
  totalTokens: number;
  /** Uncached input tokens, summed over every model call. */
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the prompt cache. */
  cacheWriteTokens: number;
  cacheReadTokens: number;
  /** What the run cost in USD at `priceTableVersion` prices; null if a model wasn't in the table. */
  costUsd: number | null;
  /** `version` of apps/control-plane/pricing.json used for `costUsd`. */
  priceTableVersion: string;
  stepsCount: number;
  patch: string;
  /** The commit the sandbox checked out; null with no repo, or an older sandbox service. */
  commitSha: string | null;
  /**
   * SHA-256 of the target repo's AGENTS.md and CLAUDE.md, for those present (src/instructionFiles.ts).
   * Empty with neither file or no repo; absent if the run failed before they were read.
   */
  instructionFiles?: InstructionFileHashes;
  /** `unverified`: nothing to check the change against. `pending`: a red test was confirmed; see `redGreen`. */
  verification: Verification;
  /** What the factory's own red-green check found (src/redGreen.ts). */
  redGreen: RedGreenReport;
  testCommand: string | null;
  /** When the run started (the task's /start) and finished, ISO-8601 UTC, and the time between. */
  startedAt: string;
  completedAt: string;
  durationMs: number;
  /** Set only on a run that failed: where it broke and why. */
  error?: { kind: RunErrorKind; message: string };
}

export interface RepoTarget {
  url: string;
  ref: string;
}

export interface AgentLoopOptions {
  env: Env;
  prompt: string;
  taskId: string;
  /** Repo the sandbox clones before the agent starts. */
  repo?: RepoTarget;
  /** The task is a bug fix, so it can't end without a red test (src/redGreen.ts). */
  testRequired?: boolean;
  onStep: (step: StepAudit) => void;
  onChunk: (chunk: string) => void;
  /**
   * A config to run instead of agent-config.json, in the same shape. For tests and for replaying
   * tasks against a candidate config; the GANTRY_MODEL and GANTRY_EFFORT overrides still apply.
   */
  agentConfig?: unknown;
  /** Called once the sandbox is up, with the commit it checked out (null with no repo). */
  onSession?: (session: { sandboxId: string; commit: string | null }) => void;
  /** Called once the agent config is resolved, before the sandbox starts. */
  onAgentConfig?: (resolved: ResolvedAgentConfig) => void;
  /** Called once .gantry.yml has been read, before setup runs. */
  onConfig?: (config: GantryConfig, verification: Verification) => void;
  /** When the task started; defaults to when the loop is called. Recorded with the duration. */
  startedAt?: Date;
  /**
   * Read each changed file out of the sandbox before it's terminated, for a PR (src/pullRequest.ts).
   * The result goes to `onChanges`, not into telemetry.
   */
  collectChanges?: boolean;
  onChanges?: (changes: WorkspaceChanges) => void;
}

/** A tool the model can call: its definition, the schema its input must pass, and its body. */
interface AgentTool {
  definition: Anthropic.Beta.BetaTool;
  schema: z.ZodType<any>;
  run: (input: any) => Promise<unknown>;
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentTelemetry> {
  const { env, prompt, taskId, repo, onStep, onConfig, onAgentConfig } = options;
  const startedAt = options.startedAt ?? new Date();

  const resolved = await resolveAgentConfig(
    { model: env.GANTRY_MODEL, effort: env.GANTRY_EFFORT },
    options.agentConfig ?? rawAgentConfig
  );
  const agentConfig = resolved.config;
  const { budgets } = agentConfig;
  onAgentConfig?.(resolved);

  const client = new Anthropic({
    apiKey: env.AI_GATEWAY_API_KEY,
    // Unset in production; the tests point it at the mock Anthropic server.
    baseURL: env.ANTHROPIC_BASE_URL || undefined
  });
  const modelId = agentConfig.model;
  const effort = agentConfig.effort;

  // What the run has done so far. A failed run's record is built from these too.
  const meter = new UsageMeter();
  let stepCounter = 0;
  let commitSha: string | null = null;
  let instructionFiles: InstructionFileHashes | null = null;
  let testCommand: string | null = null;

  const record = (fields: Pick<AgentTelemetry, "patch" | "verification" | "redGreen" | "error">): AgentTelemetry => {
    const completedAt = new Date();
    return {
      taskId,
      model: modelId,
      effort,
      agentConfigVersion: resolved.version,
      agentConfigHash: resolved.hash,
      totalTokens: meter.totalTokens,
      ...meter.tokens,
      costUsd: meter.costUsd,
      priceTableVersion: meter.priceTableVersion,
      stepsCount: stepCounter,
      patch: fields.patch,
      commitSha,
      ...(instructionFiles ? { instructionFiles } : {}),
      verification: fields.verification,
      redGreen: fields.redGreen,
      testCommand,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: completedAt.getTime() - startedAt.getTime(),
      ...(fields.error ? { error: fields.error } : {})
    };
  };

  /** Wraps an error the run can't recover from with the run's record so far. */
  const failed = (e: unknown, patch: string): AgentRunError => {
    const message = e instanceof Error ? e.message : String(e);
    const kind = errorKind(e);
    return new AgentRunError(
      message,
      record({
        patch,
        verification: "unverified",
        redGreen: unverifiedReport(`the run failed (${kind}) before the factory could check it`),
        error: { kind, message: message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message }
      })
    );
  };

  // 1. Initialize Modal Sandbox session
  let sessionId: string;
  try {
    const initRes = await fetch(`${env.MODAL_SANDBOX_URL}/session/create`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.AGENT_SANDBOX_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ taskId, repo_url: repo?.url, ref: repo?.ref })
    });

    if (!initRes.ok) {
      throw new SandboxError(`Failed to initialize Modal Sandbox: ${await initRes.text()}`);
    }

    const initData = (await initRes.json()) as { sessionId?: string; sandbox_id?: string; commit?: string | null };
    sessionId = initData.sessionId || initData.sandbox_id || "";
    commitSha = typeof initData.commit === "string" ? initData.commit : null;
  } catch (e) {
    throw failed(e instanceof Error && !(e instanceof SandboxError) ? new SandboxError(e.message) : e, "");
  }
  options.onSession?.({ sandboxId: sessionId, commit: commitSha });

  const callSandbox = async (endpoint: string, payload: Record<string, unknown>) => {
    const res = await fetch(`${env.MODAL_SANDBOX_URL}${endpoint}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.AGENT_SANDBOX_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ sessionId, sandbox_id: sessionId, ...payload })
    });
    if (!res.ok) {
      throw new SandboxError(`Sandbox API error [${endpoint}]: ${await res.text()}`);
    }
    return res.json();
  };

  /** POST /file/read; null when the file doesn't exist (the service answers 404). */
  const readSandboxFile = async (path: string): Promise<{ content: string; truncated: boolean } | null> => {
    const res = await fetch(`${env.MODAL_SANDBOX_URL}/file/read`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.AGENT_SANDBOX_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ sessionId, sandbox_id: sessionId, path })
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new SandboxError(`Sandbox API error [/file/read]: ${await res.text()}`);
    const data = (await res.json()) as { content?: string; truncated?: boolean };
    return { content: data.content ?? "", truncated: data.truncated === true };
  };
  const readOptionalFile = async (path: string) => (await readSandboxFile(path))?.content ?? null;

  const fileTools = new FileTools(
    {
      read: readSandboxFile,
      write: async (path, content) => {
        await callSandbox("/file/write", { path, content });
      }
    },
    { readLimit: budgets.readLimitLines }
  );

  /**
   * Runs a tool body, records the step, and hands errors back to the model as `{error}`, so a
   * bad path or a stale edit is something the model can fix rather than the end of the task.
   */
  const audited = async <T>(toolName: string, input: Record<string, unknown>, run: () => Promise<T>) => {
    let output: T | { error: string };
    try {
      output = await run();
    } catch (e) {
      output = { error: e instanceof Error ? e.message : String(e) };
    }
    onStep({ stepIndex: ++stepCounter, toolName, input, output });
    return output;
  };

  // The patch, set once the changes are captured. With red-green on, this is what the last check ran against.
  let patch: string | null = null;
  /** Set when the agent loop starts; before that the agent can't have changed anything. */
  let agentStarted = false;

  try {
    // 2. Hash the repo's instruction files before setup or the agent can change them.
    instructionFiles = repo ? await hashInstructionFiles(readOptionalFile) : {};

    // Read .gantry.yml (only a cloned repo has one) and run its setup commands.
    const gantryYml = repo ? await readOptionalFile(GANTRY_CONFIG_PATH) : null;
    let config: GantryConfig;
    try {
      config = parseGantryConfig(gantryYml);
    } catch (e) {
      throw new SetupError(e instanceof Error ? e.message : String(e));
    }
    testCommand = config.test ?? null;
    const verification = verificationFor(config);
    onConfig?.(config, verification);

    for (const command of config.setup) {
      const data = (await callSandbox("/exec", {
        command,
        timeout_seconds: budgets.setupTimeoutSeconds
      })) as ExecResult;
      onStep({
        stepIndex: ++stepCounter,
        toolName: "setup",
        input: { command },
        output: { exit_code: data.exit_code, stdout: tail(data.stdout, budgets.maxCommandOutputChars), stderr: tail(data.stderr, budgets.maxCommandOutputChars) }
      });
      if (data.exit_code !== 0) {
        throw new SetupError(`Setup command failed (exit ${data.exit_code}): ${command}\n${tail(data.stderr, 2000)}`);
      }
    }

    // Cut the sandbox off from the network before the model runs anything (threat model T4 / B5).
    // Clone and setup could reach GitHub and the package registries; from here on nothing can, so
    // code the agent writes or runs can't send the repo out. If the lock fails, callSandbox throws
    // and the task fails rather than run with the network open.
    await callSandbox("/session/lock-network", {});

    // 3. The tools. Their descriptions come from agent-config.json (below). Sandbox failures in runCommand, getDiff and runTests throw and fail the task;
    //    the file tools hand their errors back to the model.
    const tools: AgentTool[] = [
      {
        definition: {
          name: "runCommand",
          input_schema: {
            type: "object",
            properties: {
              command: { type: "string", description: "The bash command to execute (e.g. pytest, git status)" }
            },
            required: ["command"]
          }
        },
        schema: z.object({ command: z.string() }),
        run: async ({ command }: { command: string }) => {
          const data = (await callSandbox("/exec", { command })) as ExecResult;
          // Only the tail goes back: the whole transcript is re-sent every turn, so one huge
          // output would be paid for again on every later turn.
          const output = {
            exit_code: data.exit_code,
            stdout: tail(data.stdout, budgets.maxCommandOutputChars),
            stderr: tail(data.stderr, budgets.maxCommandOutputChars)
          };
          onStep({ stepIndex: ++stepCounter, toolName: "runCommand", input: { command }, output });
          return output;
        }
      },
      {
        definition: {
          name: "readFile",
          input_schema: {
            type: "object",
            properties: {
              path: { type: "string", description: "File path relative to the repo root" },
              offset: { type: "integer", description: "1-based line number to start from. Defaults to 1." },
              limit: { type: "integer", description: `Maximum number of lines to return. Defaults to ${budgets.readLimitLines}.` }
            },
            required: ["path"]
          }
        },
        schema: z.object({
          path: z.string(),
          offset: z.number().int().optional(),
          limit: z.number().int().optional()
        }),
        run: (input) => audited("readFile", input, () => fileTools.readFile(input))
      },
      {
        definition: {
          name: "editFile",
          input_schema: {
            type: "object",
            properties: {
              path: { type: "string", description: "File path relative to the repo root" },
              edits: {
                type: "array",
                description: "One or more targeted, non-overlapping replacements.",
                items: {
                  type: "object",
                  properties: {
                    oldText: { type: "string", description: "Exact text to replace. Must be unique in the original file." },
                    newText: { type: "string", description: "Replacement text." }
                  },
                  required: ["oldText", "newText"]
                }
              }
            },
            required: ["path", "edits"]
          }
        },
        schema: z.preprocess(
          prepareEditArguments,
          z.object({
            path: z.string(),
            edits: z.array(z.object({ oldText: z.string(), newText: z.string() }))
          })
        ),
        run: (input) =>
          audited("editFile", { path: input.path, edits: input.edits.length }, () => fileTools.editFile(input))
      },
      {
        definition: {
          name: "writeFile",
          input_schema: {
            type: "object",
            properties: {
              path: { type: "string", description: "File path relative to the repo root" },
              content: { type: "string", description: "Complete file contents" }
            },
            required: ["path", "content"]
          }
        },
        schema: z.object({ path: z.string(), content: z.string() }),
        run: ({ path, content }: { path: string; content: string }) =>
          audited("writeFile", { path, contentLength: content.length }, () => fileTools.writeFile({ path, content }))
      },
      {
        definition: {
          name: "getDiff",
          input_schema: { type: "object", properties: {} }
        },
        schema: z.object({}).passthrough(),
        run: async () => {
          const data = (await callSandbox("/exec", { command: DIFF_COMMAND })) as { stdout: string };
          onStep({
            stepIndex: ++stepCounter,
            toolName: "getDiff",
            input: {},
            output: { patchLength: data.stdout?.length ?? 0 }
          });
          return { patch: data.stdout || "" };
        }
      }
    ];
    const exec = (command: string) => callSandbox("/exec", { command }) as Promise<ExecResult>;
    /** Null when red-green can't run; `redGreenOff` then says why. */
    let redGreen: RedGreen | null = null;
    let redGreenOff = "the repo has no test command in .gantry.yml";
    if (config.test && !agentConfig.tools.submitRedTest) {
      redGreenOff = "agent-config.json doesn't offer submitRedTest";
    }
    if (config.test && agentConfig.tools.submitRedTest) {
      const verifier = new RedGreen({
        suiteCommand: config.test,
        testRequired: options.testRequired,
        baseCommit: commitSha,
        exec,
        runCheck: async (name, command) => {
          const data = (await callSandbox("/exec", { command, timeout_seconds: budgets.testTimeoutSeconds })) as ExecResult;
          const output = {
            exit_code: data.exit_code,
            stdout: tail(data.stdout, budgets.maxCommandOutputChars),
            stderr: tail(data.stderr, budgets.maxCommandOutputChars)
          };
          onStep({ stepIndex: ++stepCounter, toolName: name, input: { command }, output });
          return output;
        },
        readFile: readSandboxFile,
        writeFile: async (path, content) => {
          await callSandbox("/file/write", { path, content });
        },
        captureChanges: () => captureChanges()
      });
      redGreen = verifier;
      tools.push(
        {
          definition: {
            name: "submitRedTest",
            input_schema: {
              type: "object",
              properties: {
                testFiles: {
                  type: "array",
                  items: { type: "string" },
                  description: "Every file you added or edited for the test, relative to the repo root"
                },
                testCommand: { type: "string", description: "Command that runs only this test, from the repo root" }
              },
              required: ["testFiles", "testCommand"]
            }
          },
          schema: z.object({
            testFiles: z.array(z.string().min(1)).min(1).max(20),
            testCommand: z.string().trim().min(1).max(1000)
          }),
          run: (input) => audited("submitRedTest", input, () => verifier.submitRedTest(input))
        },
        {
          definition: {
            name: "noTestApplicable",
            input_schema: {
              type: "object",
              properties: { reason: { type: "string", description: "Why no test can cover this change" } },
              required: ["reason"]
            }
          },
          schema: z.object({ reason: z.string().trim().min(1) }),
          run: (input) => audited("noTestApplicable", input, async () => verifier.noTestApplicable(input.reason))
        }
      );
    }
    if (config.test) {
      const testCommand = config.test;
      tools.push({
        definition: {
          name: "runTests",
          input_schema: { type: "object", properties: {} }
        },
        schema: z.object({}).passthrough(),
        run: async () => {
          const data = (await callSandbox("/exec", {
            command: testCommand,
            timeout_seconds: budgets.testTimeoutSeconds
          })) as ExecResult;
          const output = {
            exit_code: data.exit_code,
            stdout: tail(data.stdout, budgets.maxCommandOutputChars),
            stderr: tail(data.stderr, budgets.maxCommandOutputChars)
          };
          onStep({ stepIndex: ++stepCounter, toolName: "runTests", input: { command: testCommand }, output });
          return output;
        }
      });
    }
    // The config picks which tools are offered and words what the model sees about each.
    const descriptionValues = {
      readLimit: budgets.readLimitLines,
      maxLineLength: MAX_LINE_LENGTH,
      testCommand: config.test ?? ""
    };
    const offered = tools.filter((t) => agentConfig.tools[t.definition.name as keyof AgentConfig["tools"]]);
    for (const t of offered) {
      t.definition.description = fillTemplate(agentConfig.tools[t.definition.name as keyof AgentConfig["tools"]]!, descriptionValues);
    }

    // The patch, and the changed files for a PR.
    const captureChanges = async () => {
      patch = ((await callSandbox("/exec", { command: DIFF_COMMAND })) as { stdout: string }).stdout || "";
      if (!options.collectChanges) return;
      let changes: WorkspaceChanges;
      try {
        changes = await collectWorkspaceChanges({ exec, readFile: readSandboxFile }, commitSha);
      } catch (e) {
        changes = { files: [], problems: [`couldn't read the changes from the sandbox: ${e instanceof Error ? e.message : String(e)}`] };
      }
      options.onChanges?.(changes);
    };

    const toolsByName = new Map(offered.map((t) => [t.definition.name, t]));

    /** Runs one tool call and returns its result block. Bad input goes back to the model as an error. */
    const runToolUse = async (block: Anthropic.Beta.BetaToolUseBlock): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
      const agentTool = toolsByName.get(block.name);
      const parsed = agentTool?.schema.safeParse(block.input);
      if (!agentTool || !parsed?.success) {
        const error = agentTool
          ? `Invalid input for ${block.name}: ${parsed!.error!.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`
          : `Unknown tool: ${block.name}`;
        onStep({ stepIndex: ++stepCounter, toolName: block.name, input: { invalid: true }, output: { error } });
        return { type: "tool_result", tool_use_id: block.id, content: JSON.stringify({ error }), is_error: true };
      }
      const output = await agentTool.run(parsed.data);
      return { type: "tool_result", tool_use_id: block.id, content: JSON.stringify(output) };
    };

    // 4. The agent loop: one model turn, then every tool call it made, until it stops calling tools.
    //    Each assistant turn goes back exactly as the API returned it, thinking blocks included.
    const system = buildSystemPrompt({ repo, testCommand: config.test }, agentConfig);
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
    const useFallbacks = FALLBACK_MODELS.has(modelId);
    agentStarted = true;

    for (let turn = 0; turn < budgets.maxTurns; turn++) {
      const response = await client.beta.messages.create({
        model: modelId,
        max_tokens: budgets.maxOutputTokensPerTurn,
        system,
        messages,
        tools: offered.map((t) => t.definition),
        thinking: { type: "adaptive" },
        output_config: { effort },
        // Caches the conversation so far; later turns re-read it at a cache-read price (see pricing.json).
        cache_control: { type: "ephemeral" },
        ...(useFallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {})
      });

      meter.add(response.usage, modelId);

      if (response.stop_reason === "refusal") {
        const category = response.stop_details?.category ?? "unspecified";
        throw new ModelError(`The model declined to continue (refusal category: ${category}).`);
      }
      // The token budget is spent: keep what the agent has done and stop, as at the turn budget.
      if (budgets.maxTotalTokens !== null && meter.totalTokens >= budgets.maxTotalTokens) break;

      // The API refuses an empty assistant message, and a failed check may add a message after this one.
      if (response.content.length > 0) messages.push({ role: "assistant", content: response.content });
      const toolUses = response.content.filter(
        (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use"
      );

      if (toolUses.length > 0) {
        // All results go back together in one user message.
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const block of toolUses) results.push(await runToolUse(block));
        messages.push({ role: "user", content: results });
        continue;
      }
      if (response.stop_reason === "pause_turn") continue;
      if (response.stop_reason === "max_tokens") {
        messages.push({ role: "user", content: "Your reply hit the output limit. Continue, in smaller steps." });
        continue;
      }
      // The agent thinks it's done. The factory checks, and may send it back.
      const next = (await redGreen?.agentStopped(turn + 1 < budgets.maxTurns)) ?? null;
      if (next === null) break;
      messages.push({ role: "user", content: next });
    }

    // A run that hit its budget gets its check here.
    const report = redGreen ? await redGreen.finish() : unverifiedReport(redGreenOff);
    if (patch === null) await captureChanges();

    return record({
      patch: patch ?? "",
      verification: report.result === "unverified" ? "unverified" : verification,
      redGreen: report
    });
  } catch (e) {
    // Keep what the agent changed before the failure, if the sandbox can still say.
    let patchSoFar = patch ?? "";
    if (patch === null && agentStarted) {
      try {
        patchSoFar = ((await callSandbox("/exec", { command: DIFF_COMMAND })) as { stdout: string }).stdout || "";
      } catch {
        // The sandbox is gone or broken; the record goes without the patch.
      }
    }
    throw failed(e, patchSoFar);
  } finally {
    // Guarantees sandbox container teardown
    await fetch(`${env.MODAL_SANDBOX_URL}/session/terminate`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.AGENT_SANDBOX_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ sessionId, sandbox_id: sessionId })
    }).catch((e) => console.error("Sandbox termination error:", e));
  }
}

/** The system prompt, built from the config's prompt sections. Defaults to the checked-in config. */
export function buildSystemPrompt(
  opts: { repo?: RepoTarget; testCommand?: string },
  agentConfig: Pick<AgentConfig, "systemPrompt"> = rawAgentConfig as AgentConfig
): string {
  const p = agentConfig.systemPrompt;
  const values = {
    repoUrl: opts.repo?.url ?? "",
    ref: opts.repo?.ref ?? "",
    testCommand: opts.testCommand ?? ""
  };
  const sections = [p.intro, ...(opts.repo ? [p.withRepo] : []), p.task, opts.testCommand ? p.withTests : p.withoutTests, p.closing];
  return sections.map((section) => fillTemplate(section, values)).join("\n");
}
