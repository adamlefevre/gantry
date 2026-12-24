#!/usr/bin/env node
// gantry: a small CLI over the control plane's /api routes. No dependencies beyond Node 18+.
//
//   export GANTRY_URL=https://gantry-control-plane.<subdomain>.workers.dev
//   export GANTRY_API_TOKEN=...            # the Worker secret of the same name
//
//   id=$(scripts/gantry.mjs run --repo owner/name --issue 12)
//   scripts/gantry.mjs wait "$id" && scripts/gantry.mjs steps "$id"
//
// Run `scripts/gantry.mjs help` for every command. The token is read from the environment only
// (never from argv, where `ps` would show it), sent only as a bearer header, and never printed.
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const USAGE = `Usage: gantry <command> [options]

Commands:
  run     Start a task and print its ID.
            --repo owner/name --issue N        an issue task (--issue may also be an issue URL)
            --prompt TEXT [--repo-url URL]     a prompt task (with --issue: extra operator instructions)
            --ref REF                          branch, tag or SHA to check out (default: the repo's HEAD)
            --config FILE                      run this agent-config.json instead of the deployed one
            --id ID                            task ID (default: cli-<UTC time>-<random>)
  status  ID...   Print each task's status.
  steps   ID      Print a task's steps.
  wait    ID...   Poll until every task is RESOLVED or FAILED.
            --timeout SECONDS (default 1800)  --interval SECONDS (default 15)

Options for every command:
  --json         One JSON object per task, one per line, on stdout.
  --url URL      The control plane (default: $GANTRY_URL).

Environment: GANTRY_URL, GANTRY_API_TOKEN (required; never printed).
Exit codes: 0 success; 1 a task failed, timed out or wasn't found; 2 a usage, config or API error.`;

const TERMINAL = new Set(["RESOLVED", "FAILED"]);
const TASK_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** A usage, config or API error: exit code 2. */
export class CliError extends Error {
  constructor(message, { status, retryable = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

/** A task ID for `run` without `--id`: sortable by start time, unique within a batch. */
export function newTaskId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `cli-${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * Runs one gantry command. `io` is injectable for tests: `env`, `fetch`, `stdout` and `stderr`
 * (anything with `write`), and `sleep`. Resolves to the exit code; never calls process.exit.
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const token = env.GANTRY_API_TOKEN ?? "";
  // Belt and braces: nothing the CLI writes may contain the token, even if a server echoes it.
  const redact = (text) => (token ? String(text).split(token).join("***") : String(text));
  const print = (line) => out.write(`${redact(line)}\n`);
  const warn = (line) => err.write(`${redact(line)}\n`);

  try {
    return await dispatch(argv, { env, token, print, warn, fetch: io.fetch ?? globalThis.fetch, sleep: io.sleep ?? defaultSleep });
  } catch (e) {
    warn(`gantry: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

const COMMON = {
  json: { type: "boolean", default: false },
  url: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
};

const OPTIONS = {
  run: {
    ...COMMON,
    repo: { type: "string" },
    issue: { type: "string" },
    prompt: { type: "string" },
    "repo-url": { type: "string" },
    ref: { type: "string" },
    config: { type: "string" },
    id: { type: "string" },
  },
  status: COMMON,
  steps: COMMON,
  wait: { ...COMMON, timeout: { type: "string" }, interval: { type: "string" } },
};

async function dispatch(argv, ctx) {
  const [command, ...rest] = argv;
  if (!command) {
    ctx.warn(USAGE);
    return 2;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    ctx.print(USAGE);
    return 0;
  }
  const options = OPTIONS[command];
  if (!options) throw new CliError(`unknown command "${command}". Run \`gantry help\`.`);

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new CliError(`${e instanceof Error ? e.message : String(e)}. Run \`gantry help\`.`);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    ctx.print(USAGE);
    return 0;
  }

  const api = client(values.url ?? ctx.env.GANTRY_URL, ctx.token, ctx.fetch);
  const json = values.json;

  if (command === "run") {
    if (positionals.length) throw new CliError(`run takes no positional arguments (got "${positionals[0]}")`);
    return run(values, api, ctx, json);
  }

  const ids = positionals;
  if (ids.length === 0) throw new CliError(`${command} needs a task ID`);
  if (command === "steps" && ids.length > 1) throw new CliError("steps takes one task ID");
  for (const id of ids) checkTaskId(id);

  if (command === "status") return status(ids, api, ctx, json);
  if (command === "steps") return steps(ids[0], api, ctx, json);
  return wait(ids, values, api, ctx, json);
}

function checkTaskId(id) {
  if (!TASK_ID_RE.test(id)) throw new CliError(`"${id}" isn't a task ID: use letters, digits, ".", "_" and "-" (at most 128)`);
}

/** The /api client. Refuses to send the token anywhere but https, or plain http to this machine. */
export function client(baseUrl, token, fetchImpl) {
  if (!baseUrl) throw new CliError("set GANTRY_URL to the control plane's URL (or pass --url)");
  if (!token) throw new CliError("set GANTRY_API_TOKEN (the Worker secret of the same name)");
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new CliError(`GANTRY_URL isn't a URL: ${baseUrl}`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) {
    throw new CliError(`refusing to send the API token to ${base.origin}: use https (plain http only for localhost)`);
  }
  if (base.username || base.password) throw new CliError("GANTRY_URL must not contain credentials");
  const root = base.href.replace(/\/+$/, "");

  return async function call(method, taskId, route, body) {
    const path = `/api/tasks/${encodeURIComponent(taskId)}/${route}`;
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res;
    try {
      res = await fetchImpl(`${root}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new CliError(`${method} ${path}: ${e instanceof Error ? e.message : String(e)}`, { retryable: true });
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON (a 404 from the router, an HTML error page): the text goes into the message.
    }
    if (!res.ok) {
      const reason = (data && typeof data.error === "string" && data.error) || text.slice(0, 500) || res.statusText;
      throw new CliError(`${method} ${path}: HTTP ${res.status}: ${reason}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    if (data === null || typeof data !== "object") throw new CliError(`${method} ${path}: expected JSON, got: ${text.slice(0, 200)}`);
    return data;
  };
}

/** The start body for `run`, from its flags. Exported for tests. */
export async function startBody(values) {
  const body = {};
  if (values.issue !== undefined) {
    body.issue = /^\d+$/.test(values.issue) ? Number(values.issue) : values.issue;
    if (values.repo !== undefined) body.repo = values.repo;
  } else if (values.repo !== undefined) {
    throw new CliError("--repo needs --issue (for a prompt task, use --repo-url https://github.com/owner/name)");
  } else if (values.prompt === undefined) {
    throw new CliError("run needs --issue (with --repo, or an issue URL) or --prompt");
  }
  if (values.prompt !== undefined) body.prompt = values.prompt;
  if (values["repo-url"] !== undefined) body.repoUrl = values["repo-url"];
  if (values.ref !== undefined) body.ref = values.ref;
  if (values.config !== undefined) {
    let text;
    try {
      text = await readFile(values.config, "utf8");
    } catch (e) {
      throw new CliError(`can't read --config ${values.config}: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      body.agentConfig = JSON.parse(text);
    } catch (e) {
      throw new CliError(`--config ${values.config} isn't JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return body;
}

async function run(values, api, ctx, json) {
  const taskId = values.id ?? newTaskId();
  checkTaskId(taskId);
  const body = await startBody(values);
  const data = await api("POST", taskId, "start", body);
  const id = typeof data.taskId === "string" ? data.taskId : taskId;
  ctx.print(json ? JSON.stringify({ taskId: id, started: true }) : id);
  return 0;
}

async function status(ids, api, ctx, json) {
  let code = 0;
  for (const id of ids) {
    const { task } = await api("GET", id, "status");
    if (!task) code = 1;
    if (json) ctx.print(JSON.stringify({ taskId: id, status: task?.status ?? null, task: task ?? null }));
    else ctx.print(statusLine(id, task));
  }
  return code;
}

/** `id<TAB>STATUS`, then cost, duration and error when the row has them. `label` replaces the status. */
function statusLine(id, task, label) {
  if (!task) return `${id}\t${label ?? "NOT_FOUND"}`;
  const parts = [id, label ?? task.status];
  if (task.cost_usd !== null && task.cost_usd !== undefined) parts.push(`$${Number(task.cost_usd).toFixed(4)}`);
  if (task.duration_ms !== null && task.duration_ms !== undefined) parts.push(`${Math.round(Number(task.duration_ms) / 1000)}s`);
  if (task.error) parts.push(`error: ${String(task.error).split("\n")[0]}`);
  return parts.join("\t");
}

async function steps(id, api, ctx, json) {
  const { steps: list } = await api("GET", id, "steps");
  const rows = Array.isArray(list) ? list : [];
  if (json) {
    ctx.print(JSON.stringify({ taskId: id, steps: rows }));
    return 0;
  }
  for (const step of rows) {
    const input = typeof step.tool_input === "string" ? step.tool_input : JSON.stringify(step.tool_input ?? null);
    ctx.print(`${step.step_index}\t${step.tool_name}\t${input.length > 120 ? `${input.slice(0, 119)}…` : input}`);
  }
  if (rows.length === 0) ctx.warn(`${id}: no steps`);
  return 0;
}

function seconds(value, name, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new CliError(`--${name} must be a positive number of seconds`);
  return n;
}

async function wait(ids, values, api, ctx, json) {
  const timeoutMs = seconds(values.timeout, "timeout", 1800) * 1000;
  const intervalMs = seconds(values.interval, "interval", 15) * 1000;
  const deadline = Date.now() + timeoutMs;
  /** id → last task row seen (null until it has one). */
  const last = new Map(ids.map((id) => [id, null]));
  const pending = new Set(ids);

  while (pending.size > 0) {
    for (const id of [...pending]) {
      let task;
      try {
        ({ task } = await api("GET", id, "status"));
      } catch (e) {
        // One dropped poll shouldn't end a half-hour wait; a refused token or a bad route should.
        if (!(e instanceof CliError && e.retryable)) throw e;
        ctx.warn(`gantry: ${e.message} (retrying)`);
        continue;
      }
      const before = last.get(id)?.status;
      last.set(id, task ?? null);
      const now = task?.status ?? "QUEUED";
      if (now !== before) ctx.warn(`${new Date().toISOString().slice(11, 19)} ${id} ${now}`);
      if (task && TERMINAL.has(task.status)) pending.delete(id);
    }
    if (pending.size === 0 || Date.now() >= deadline) break;
    await ctx.sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }

  let code = 0;
  for (const id of ids) {
    const task = last.get(id);
    const timedOut = pending.has(id);
    if (timedOut || task?.status !== "RESOLVED") code = 1;
    if (json) ctx.print(JSON.stringify({ taskId: id, status: task?.status ?? null, timedOut, task }));
    else ctx.print(statusLine(id, task, timedOut ? "TIMED_OUT" : undefined));
  }
  return code;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
