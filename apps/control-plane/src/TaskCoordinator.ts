import { DurableObject } from "cloudflare:workers";
import { AgentRunError, runAgentLoop, type AgentTelemetry } from "./agent";
import { isBug, TaskInputError } from "./github";
import { handIssueToHuman, HUMAN_LABEL } from "./issueReport";
import { resolveTaskInput, type TaskInput, type TaskStartBody } from "./taskInput";
import { parseAllowlist } from "./repoPolicy";
import type { Verification } from "./gantryConfig";
import { createInstallationToken, type GitHubAppCredentials } from "./githubApp";
import { branchName, describeRedGreen, noMentions, openDraftPullRequest } from "./pullRequest";
import { validateRef } from "./repoPolicy";
import type { WebhookStartBody } from "./webhook";
import type { WorkspaceChanges } from "./workspaceChanges";

export type { TaskStartBody };

export interface Env {
  TASK_COORDINATOR: DurableObjectNamespace;
  GANTRY_BUCKET?: R2Bucket;
  HYDRALAKE_BUCKET?: R2Bucket;
  /**
   * Comma-separated `owner/name` or `owner/*`: the repos tasks may check out. Unset or empty:
   * every task with a repo is refused (repoPolicy.ts).
   */
  GANTRY_ALLOWED_REPOS?: string;
  /** Bearer token callers must send on every /api route. Unset: all /api requests are refused. */
  GANTRY_API_TOKEN?: string;
  MODAL_SANDBOX_URL: string;
  AGENT_SANDBOX_TOKEN: string;
  /** Vercel AI Gateway key for the agent's model calls (ADR 0008). Stays in the Worker; never sent to the sandbox. */
  AI_GATEWAY_API_KEY: string;
  /** Claude model ID. Overrides `model` in agent-config.json for every run, without a code change. */
  GANTRY_MODEL?: string;
  /** Effort level per model turn (low, medium, high, xhigh or max). Overrides `effort` in agent-config.json. */
  GANTRY_EFFORT?: string;
  /** Defaults to https://api.github.com. */
  GITHUB_API_URL?: string;
  /** Optional token for fetching issues in tasks started through /api. Webhook tasks use the App's tokens. */
  GITHUB_TOKEN?: string;
  /** The GitHub App (ADR 0007): its ID, its private key (PEM), and its webhook secret. All three, or no webhook. */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** The issue label that starts a task. Defaults to ready-for-agent. */
  GANTRY_TRIGGER_LABEL?: string;
  /** Anthropic API base URL. Defaults to Anthropic's; the tests point it at the mock Anthropic server. */
  ANTHROPIC_BASE_URL?: string;
}

export interface TaskRecord {
  id: string;
  status: "QUEUED" | "RUNNING" | "RESOLVED" | "FAILED";
  prompt: string;
  repo_url: string | null;
  ref: string | null;
  issue_number: number | null;
  issue_url: string | null;
  /** The issue as read at start: GitHub's updated_at, and SHA-256 of its title and body. */
  issue_updated_at: string | null;
  issue_sha256: string | null;
  /** The commit the sandbox checked out. Null until the sandbox is up, or with no repo. */
  commit_sha: string | null;
  /** Null until .gantry.yml has been read. */
  verification: Verification | null;
  test_command: string | null;
  /** The factory's red-green check, as RedGreenReport JSON. Null until a run returns telemetry. */
  red_green: string | null;
  /** The agent config the run used (agent-config.json `version`, and the hash after overrides). */
  agent_config_version: string | null;
  agent_config_hash: string | null;
  /** When the latest run started and finished, and its length. Finish fields are null while it runs. */
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  /** The latest run's tokens and cost (see AgentTelemetry). Null until a run returns telemetry. */
  input_tokens: number | null;
  output_tokens: number | null;
  cache_write_tokens: number | null;
  cache_read_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  price_table_version: string | null;
  /** What started the latest run: "api" (POST /api/tasks/:id/start) or "github_label" (the webhook). */
  trigger: "api" | "github_label" | null;
  /** The webhook delivery and App installation behind a "github_label" run. */
  webhook_delivery_id: string | null;
  installation_id: number | null;
  /** The draft PR the run opened, or why it opened none. Only "github_label" runs open PRs. */
  pr_url: string | null;
  pr_number: number | null;
  pr_branch: string | null;
  pr_error: string | null;
  /** Why the latest run failed, when it stopped on an error (the sandbox, the model call, setup). Null otherwise. */
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface StepRecord {
  id: number;
  task_id: string;
  step_index: number;
  tool_name: string;
  tool_input: string;
  tool_output: string;
  tokens_used: number;
  created_at: string;
}

/** Where a webhook run's draft PR goes. */
interface PullRequestPlan {
  installationId: number;
  owner: string;
  repo: string;
  /** The default branch: checked out by the sandbox, and the PR's base. */
  base: string;
}

/** Installation permissions per use: fetching the issue reads only; opening the PR writes code and PRs. */
const READ_ISSUE_PERMISSIONS = { issues: "read", metadata: "read" } as const;
/** Asked for only when red-green failed, so an App without it still opens PRs. */
const REPORT_ISSUE_PERMISSIONS = { issues: "write", metadata: "read" } as const;
const OPEN_PR_PERMISSIONS = { contents: "write", pull_requests: "write", metadata: "read" } as const;
/** A failed run's error is kept on its row up to this length (setup errors carry stderr). */
const MAX_ERROR_CHARS = 4000;

export class TaskCoordinator extends DurableObject<Env> {
  private sql: SqlStorage;
  /**
   * True while this instance is starting or running the task's agent loop. A second /start in
   * that window gets 409, so one task ID can't run two loops and two sandboxes at once. It's in
   * memory on purpose: if Cloudflare restarts the object mid-run, the task row stays RUNNING
   * but the flag is gone, so the stuck task can be started again.
   */
  private running = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = this.ctx.storage.sql;
    this.initDatabase();
  }

  private initDatabase(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        prompt TEXT NOT NULL,
        repo_url TEXT,
        ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        tool_input TEXT NOT NULL,
        tool_output TEXT NOT NULL,
        tokens_used INTEGER DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        result TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
    `);

    // Durable Objects created before these columns existed: add them in place.
    const cols = this.sql.exec(`PRAGMA table_info(tasks)`).toArray().map((c: any) => c.name);
    const added: Array<[string, string]> = [
      ["repo_url", "TEXT"],
      ["ref", "TEXT"],
      ["issue_number", "INTEGER"],
      ["issue_url", "TEXT"],
      ["verification", "TEXT"],
      ["test_command", "TEXT"],
      ["agent_config_version", "TEXT"],
      ["agent_config_hash", "TEXT"],
      ["issue_updated_at", "TEXT"],
      ["issue_sha256", "TEXT"],
      ["commit_sha", "TEXT"],
      ["started_at", "TEXT"],
      ["completed_at", "TEXT"],
      ["duration_ms", "INTEGER"],
      ["input_tokens", "INTEGER"],
      ["output_tokens", "INTEGER"],
      ["cache_write_tokens", "INTEGER"],
      ["cache_read_tokens", "INTEGER"],
      ["total_tokens", "INTEGER"],
      ["cost_usd", "REAL"],
      ["price_table_version", "TEXT"],
      ["trigger", "TEXT"],
      ["webhook_delivery_id", "TEXT"],
      ["installation_id", "INTEGER"],
      ["pr_url", "TEXT"],
      ["pr_number", "INTEGER"],
      ["pr_branch", "TEXT"],
      ["pr_error", "TEXT"],
      ["error", "TEXT"],
      ["red_green", "TEXT"],
    ];
    for (const [col, type] of added) {
      if (!cols.includes(col)) this.sql.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws" || url.pathname.endsWith("/ws")) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    // Internal: only src/webhook.ts calls it, after checking GitHub's signature. The router never
    // forwards a caller's request here, so an /api caller can't ask for a PR or name an installation.
    if (url.pathname === "/webhook-start" && request.method === "POST") {
      return this.handleWebhookStart((await request.json()) as WebhookStartBody);
    }

    if ((url.pathname === "/start" || url.pathname.endsWith("/start")) && request.method === "POST") {
      let body: TaskStartBody;
      try {
        body = (await request.json()) as TaskStartBody;
      } catch {
        return Response.json({ error: "body must be JSON" }, { status: 400 });
      }
      let taskId = body.taskId;
      if (!taskId) {
        const match = url.pathname.match(/\/api\/tasks\/([^/]+)\/start/);
        taskId = match ? match[1] : `task_${Date.now()}`;
      }

      if (this.running) {
        return Response.json({ error: `task ${taskId} is already running` }, { status: 409 });
      }
      // Claimed before the first await, so two starts that arrive together can't both pass.
      this.running = true;

      let input: TaskInput;
      try {
        input = await resolveTaskInput(
          body,
          { apiUrl: this.env.GITHUB_API_URL, token: this.env.GITHUB_TOKEN },
          parseAllowlist(this.env.GANTRY_ALLOWED_REPOS)
        );
      } catch (e) {
        this.running = false;
        if (e instanceof TaskInputError) {
          return Response.json({ error: e.message }, { status: e.status });
        }
        throw e;
      }
      return this.handleStartTask(taskId, input, { trigger: "api" });
    }

    if (url.pathname === "/status" || url.pathname.endsWith("/status")) {
      const cursor = this.sql.exec(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT 1`);
      const task = cursor.toArray()[0] || null;
      return Response.json({ task });
    }

    if (url.pathname === "/steps" || url.pathname.endsWith("/steps")) {
      const cursor = this.sql.exec(`SELECT * FROM steps ORDER BY step_index ASC`);
      const steps = cursor.toArray();
      return Response.json({ steps });
    }

    return new Response("Not Found", { status: 404 });
  }

  // Public helper methods for testing and programmatic DO access
  getTask(taskId?: string): TaskRecord | null {
    const query = taskId
      ? `SELECT * FROM tasks WHERE id = ? LIMIT 1`
      : `SELECT * FROM tasks ORDER BY created_at DESC LIMIT 1`;
    const cursor = taskId ? this.sql.exec(query, taskId) : this.sql.exec(query);
    const rows = cursor.toArray() as unknown as TaskRecord[];
    return rows[0] || null;
  }

  getSteps(taskId?: string): StepRecord[] {
    const query = taskId
      ? `SELECT * FROM steps WHERE task_id = ? ORDER BY step_index ASC`
      : `SELECT * FROM steps ORDER BY step_index ASC`;
    const cursor = taskId ? this.sql.exec(query, taskId) : this.sql.exec(query);
    return cursor.toArray() as unknown as StepRecord[];
  }

  private appCredentials(): GitHubAppCredentials | null {
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_API_URL } = this.env;
    if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) return null;
    return { appId: GITHUB_APP_ID, privateKey: GITHUB_APP_PRIVATE_KEY, apiUrl: GITHUB_API_URL };
  }

  /**
   * A labeled issue (src/webhook.ts). Idempotent: a delivery that was already handled, or one that
   * arrives while this issue's task is running, starts nothing. A new label event after the run
   * has finished starts a new run, which opens its own draft PR on its own branch.
   */
  private async handleWebhookStart(body: WebhookStartBody): Promise<Response> {
    const { taskId, deliveryId } = body;
    const seen = this.sql.exec(`SELECT result FROM webhook_deliveries WHERE delivery_id = ?`, deliveryId).toArray()[0];
    if (seen) return Response.json({ ignored: `delivery already handled (${seen.result})`, taskId });

    const record = (result: string) =>
      this.sql.exec(
        `INSERT OR IGNORE INTO webhook_deliveries (delivery_id, task_id, result, received_at) VALUES (?, ?, ?, ?)`,
        deliveryId, taskId, result, new Date().toISOString()
      );

    if (this.running) {
      record("ignored: already running");
      return Response.json({ ignored: "this issue's task is already running", taskId });
    }
    const creds = this.appCredentials();
    if (!creds) return Response.json({ error: "the GitHub App isn't configured on this Worker" }, { status: 503 });
    this.running = true;

    let input: TaskInput;
    try {
      validateRef(body.defaultBranch);
      const token = await createInstallationToken(creds, body.installationId, body.repo, READ_ISSUE_PERMISSIONS);
      input = await resolveTaskInput(
        { repo: `${body.owner}/${body.repo}`, issue: body.issue, ref: body.defaultBranch },
        { apiUrl: this.env.GITHUB_API_URL, token },
        parseAllowlist(this.env.GANTRY_ALLOWED_REPOS)
      );
    } catch (e) {
      this.running = false;
      // Not recorded: GitHub's "Redeliver" button should retry a start that failed for a reason
      // that has since been fixed (a missing permission, a rate limit).
      const status = e instanceof TaskInputError ? e.status : typeof (e as any)?.status === "number" ? (e as any).status : 500;
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: status >= 400 && status < 600 ? status : 502 });
    }

    record("started");
    await this.handleStartTask(taskId, input, {
      trigger: "github_label",
      deliveryId,
      installationId: body.installationId,
      pr: { installationId: body.installationId, owner: body.owner, repo: body.repo, base: body.defaultBranch },
    });
    return Response.json({ started: true, taskId }, { status: 202 });
  }

  private async handleStartTask(
    taskId: string,
    input: TaskInput,
    start: { trigger: "api" | "github_label"; deliveryId?: string; installationId?: number; pr?: PullRequestPlan }
  ): Promise<Response> {
    const { prompt, repo, issue } = input;
    const now = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO tasks (id, status, prompt, repo_url, ref, issue_number, issue_url, issue_updated_at, issue_sha256, started_at,
         trigger, webhook_delivery_id, installation_id, created_at, updated_at)
       VALUES (?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status='RUNNING', prompt=excluded.prompt, repo_url=excluded.repo_url,
         ref=excluded.ref, issue_number=excluded.issue_number, issue_url=excluded.issue_url,
         issue_updated_at=excluded.issue_updated_at, issue_sha256=excluded.issue_sha256,
         commit_sha=NULL, started_at=excluded.started_at, completed_at=NULL, duration_ms=NULL,
         input_tokens=NULL, output_tokens=NULL, cache_write_tokens=NULL, cache_read_tokens=NULL,
         total_tokens=NULL, cost_usd=NULL, price_table_version=NULL,
         trigger=excluded.trigger, webhook_delivery_id=excluded.webhook_delivery_id, installation_id=excluded.installation_id,
         pr_url=NULL, pr_number=NULL, pr_branch=NULL, pr_error=NULL, error=NULL, red_green=NULL, updated_at=excluded.updated_at`,
      taskId, prompt, repo?.url ?? null, repo?.ref ?? null, issue?.number ?? null, issue?.url ?? null,
      issue?.updatedAt ?? null, issue?.sha256 ?? null, now, start.trigger, start.deliveryId ?? null,
      start.installationId ?? null, now, now
    );

    this.broadcast({ type: "TASK_STARTED", taskId, prompt, repo, issue, trigger: start.trigger });

    // Run execution loop in background
    const sessionPromise = this.executeAgentSession(taskId, input, new Date(now), start.pr);
    this.ctx.waitUntil(sessionPromise);

    return Response.json({ success: true, taskId });
  }

  async executeAgentSession(
    taskId: string,
    input: TaskInput,
    startedAt: Date = new Date(),
    pr?: PullRequestPlan
  ): Promise<void> {
    const { prompt, repo } = input;
    let finalStatus: "RESOLVED" | "FAILED" = "RESOLVED";
    let runError: string | null = null;
    let telemetryData: AgentTelemetry | null = null;
    let changes: WorkspaceChanges | null = null;

    try {
      telemetryData = await runAgentLoop({
        env: this.env,
        prompt,
        taskId,
        repo,
        startedAt,
        collectChanges: pr !== undefined,
        testRequired: input.issue ? isBug(input.issue.labels) : false,
        // A candidate config from the start body (replay); undefined runs the deployed agent-config.json.
        agentConfig: input.agentConfig,
        onChanges: (c) => {
          changes = c;
        },
        onSession: ({ commit }) => {
          this.sql.exec(`UPDATE tasks SET commit_sha = ?, updated_at = ? WHERE id = ?`, commit, new Date().toISOString(), taskId);
        },
        onAgentConfig: ({ version, hash }) => {
          this.sql.exec(
            `UPDATE tasks SET agent_config_version = ?, agent_config_hash = ?, updated_at = ? WHERE id = ?`,
            version, hash, new Date().toISOString(), taskId
          );
        },
        onConfig: (config, verification) => {
          this.sql.exec(
            `UPDATE tasks SET verification = ?, test_command = ?, updated_at = ? WHERE id = ?`,
            verification, config.test ?? null, new Date().toISOString(), taskId
          );
          this.broadcast({ type: "TASK_CONFIG", taskId, verification, testCommand: config.test ?? null });
        },
        onStep: (step) => {
          this.sql.exec(
            `INSERT INTO steps (task_id, step_index, tool_name, tool_input, tool_output, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            taskId,
            step.stepIndex,
            step.toolName,
            JSON.stringify(step.input),
            JSON.stringify(step.output),
            new Date().toISOString()
          );

          this.broadcast({
            type: "AGENT_STEP",
            taskId,
            stepIndex: step.stepIndex,
            toolName: step.toolName,
            output: step.output
          });
        },
        onChunk: (textChunk) => {
          this.broadcast({ type: "THOUGHT_STREAM", taskId, chunk: textChunk });
        }
      });
      this.sql.exec(
        `UPDATE tasks SET verification = ?, red_green = ?, updated_at = ? WHERE id = ?`,
        telemetryData.verification, JSON.stringify(telemetryData.redGreen), new Date().toISOString(), taskId
      );
      if (pr) {
        const ok = await this.openPullRequest(taskId, input, startedAt, pr, telemetryData, changes);
        if (!ok) finalStatus = "FAILED";
      }
    } catch (err: any) {
      finalStatus = "FAILED";
      // A run that threw still has a record: its tokens, steps and patch so far, and the error.
      if (err instanceof AgentRunError) telemetryData = err.telemetry;
      const message = err instanceof Error ? err.message : String(err);
      // Kept on the row, so /status says why the run stopped after the live stream is gone.
      runError = message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message;
      console.error(`Task ${taskId} failed:`, message);
      this.broadcast({ type: "TASK_ERROR", taskId, error: message });
    } finally {
      const now = new Date().toISOString();
      // A run that failed before the agent loop started (or in the factory itself) has no telemetry,
      // but its finish time and length still go on the row.
      const completedAt = telemetryData?.completedAt ?? now;
      const durationMs = telemetryData?.durationMs ?? Date.parse(completedAt) - startedAt.getTime();
      this.sql.exec(
        `UPDATE tasks SET status = ?, completed_at = ?, duration_ms = ?, input_tokens = ?, output_tokens = ?,
           cache_write_tokens = ?, cache_read_tokens = ?, total_tokens = ?, cost_usd = ?, price_table_version = ?,
           error = ?, updated_at = ?
         WHERE id = ?`,
        finalStatus, completedAt, durationMs,
        telemetryData?.inputTokens ?? null, telemetryData?.outputTokens ?? null,
        telemetryData?.cacheWriteTokens ?? null, telemetryData?.cacheReadTokens ?? null,
        telemetryData?.totalTokens ?? null, telemetryData?.costUsd ?? null,
        telemetryData?.priceTableVersion ?? null, runError, now, taskId
      );

      // Persist telemetry to Cloudflare R2 for lakehouse ingestion
      const bucket = this.env.GANTRY_BUCKET || this.env.HYDRALAKE_BUCKET;
      if (telemetryData && bucket) {
        const d = new Date();
        const year = d.getUTCFullYear();
        const month = String(d.getUTCMonth() + 1).padStart(2, "0");
        const key = `telemetry/year=${year}/month=${month}/${taskId}.json`;

        try {
          await bucket.put(key, JSON.stringify(telemetryData, null, 2), {
            customMetadata: { taskId, status: finalStatus }
          });
        } catch (r2Err) {
          console.error("Failed to persist telemetry to R2:", r2Err);
        }
      }

      this.broadcast({ type: "TASK_FINISHED", taskId, status: finalStatus });
      this.running = false;
    }
  }

  /**
   * Commits the run's changes to a new branch and opens a draft PR. Always a draft, whatever
   * red-green found: it can't tell whether the red test reproduces the issue, so a person reviews each one.
   * A failed red-green check opens no PR: the issue gets a comment and the ready-for-human label.
   * Returns false, with the reason in pr_error, when there's no PR for a reason like these; no changes isn't a failure.
   */
  private async openPullRequest(
    taskId: string,
    input: TaskInput,
    startedAt: Date,
    pr: PullRequestPlan,
    telemetry: AgentTelemetry,
    changes: WorkspaceChanges | null
  ): Promise<boolean> {
    const setPr = (fields: { url?: string; number?: number; branch?: string; error?: string }) =>
      this.sql.exec(
        `UPDATE tasks SET pr_url = ?, pr_number = ?, pr_branch = ?, pr_error = ?, updated_at = ? WHERE id = ?`,
        fields.url ?? null, fields.number ?? null, fields.branch ?? null, fields.error ?? null, new Date().toISOString(), taskId
      );
    const fail = (error: string) => {
      setPr({ error });
      this.broadcast({ type: "PR_FAILED", taskId, error });
      return false;
    };

    if (telemetry.redGreen.result === "failed") {
      const reason = `no PR opened: red-green failed: ${telemetry.redGreen.reason}`;
      try {
        await this.reportFailedCheck(taskId, input, pr, telemetry);
        return fail(reason);
      } catch (e) {
        return fail(`${reason}; and Gantry couldn't update the issue: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!changes) return fail("the run didn't report its changes");
    if (changes.problems.length > 0) {
      return fail(`no PR opened: ${changes.problems.slice(0, 10).join("; ")}`);
    }
    if (changes.files.length === 0) {
      setPr({ error: "no PR opened: the agent made no changes" });
      return true;
    }
    if (!telemetry.commitSha || !/^[0-9a-f]{40}$/.test(telemetry.commitSha)) {
      return fail("no PR opened: the sandbox didn't report the commit it checked out");
    }
    const creds = this.appCredentials();
    if (!creds || !input.issue) return fail("no PR opened: the GitHub App isn't configured");

    const issue = input.issue;
    const branch = branchName(issue.number, startedAt);
    const title = noMentions(`Resolve #${issue.number}: ${issue.title}`.slice(0, 200));
    const cost = telemetry.costUsd === null ? "unknown" : `$${telemetry.costUsd.toFixed(2)}`;
    const fileList = changes.files.slice(0, 50).map((f) => `- \`${f.path}\` (${f.status})`);
    if (changes.files.length > 50) fileList.push(`- and ${changes.files.length - 50} more`);
    const body = [
      `Fixes #${issue.number}`,
      "",
      `Gantry wrote this change after the issue was labeled \`${this.env.GANTRY_TRIGGER_LABEL || "ready-for-agent"}\`.`,
      "",
      ...describeRedGreen(telemetry.redGreen),
      "",
      "| | |",
      "|---|---|",
      `| Task | \`${taskId}\` |`,
      `| Base commit | ${telemetry.commitSha} |`,
      `| Model | \`${telemetry.model}\` (effort ${telemetry.effort}) |`,
      `| Agent config | ${telemetry.agentConfigVersion} (\`${telemetry.agentConfigHash}\`) |`,
      `| Verification | red-green ${telemetry.redGreen.result} |`,
      `| Cost | ${cost} |`,
      "",
      "Files changed:",
      ...fileList,
    ].join("\n");
    // Paths come from the agent; a backtick in one could end its code span and let an @ ping someone.
    const safeBody = noMentions(body);

    try {
      const token = await createInstallationToken(creds, pr.installationId, pr.repo, OPEN_PR_PERMISSIONS);
      const opened = await openDraftPullRequest({
        apiUrl: this.env.GITHUB_API_URL,
        token,
        owner: pr.owner,
        repo: pr.repo,
        base: pr.base,
        baseCommit: telemetry.commitSha,
        branch,
        files: changes.files,
        commitMessage: noMentions(`Resolve #${issue.number}: ${issue.title}`.slice(0, 72)) + `\n\nWritten by Gantry, task ${taskId}.`,
        title,
        body: safeBody,
      });
      setPr({ url: opened.url, number: opened.number, branch: opened.branch });
      this.broadcast({ type: "PR_OPENED", taskId, url: opened.url, number: opened.number, branch: opened.branch });
      return true;
    } catch (e) {
      return fail(`no PR opened: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Red-green failed: says why on the issue and hands it to a person, in place of a PR. */
  private async reportFailedCheck(taskId: string, input: TaskInput, pr: PullRequestPlan, telemetry: AgentTelemetry): Promise<void> {
    const creds = this.appCredentials();
    if (!creds || !input.issue) throw new Error("the GitHub App isn't configured");
    const triggerLabel = this.env.GANTRY_TRIGGER_LABEL || "ready-for-agent";
    const comment = [
      "Gantry worked on this issue but opened no PR, because its change failed the check.",
      "",
      ...describeRedGreen(telemetry.redGreen),
      "",
      `Task \`${taskId}\`, base commit ${telemetry.commitSha}. The patch is in the task's telemetry record.`,
      `The issue is now labeled \`${HUMAN_LABEL}\`. To have Gantry try again, add \`${triggerLabel}\` back.`,
    ].join("\n");
    const token = await createInstallationToken(creds, pr.installationId, pr.repo, REPORT_ISSUE_PERMISSIONS);
    await handIssueToHuman({
      apiUrl: this.env.GITHUB_API_URL,
      token,
      owner: pr.owner,
      repo: pr.repo,
      issue: input.issue.number,
      triggerLabel,
      comment: noMentions(comment),
    });
  }

  private broadcast(message: object): void {
    const payload = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Socket closed
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Keepalive ping/pong handled automatically by DO WebSocket Hibernation
    if (message === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    ws.close();
  }
}
