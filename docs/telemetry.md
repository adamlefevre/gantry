# Telemetry contract (v1)

The factory's only link to the lakehouse ([gantry-lakehouse](https://github.com/adamlefevre/gantry-lakehouse)) is the telemetry it writes to R2. This file is the contract between the two repos. Change it on purpose: bump the version, and update the lakehouse's readers in the same change window.

## Where

- Bucket: the `GANTRY_BUCKET` R2 binding (`bucket_name` in `apps/control-plane/wrangler.jsonc`, `gantry` by default). The lakehouse's `R2_BUCKET_NAME` must point at the same bucket.
- Key: `telemetry/year=YYYY/month=MM/<taskId>.json`. Year and month are UTC, taken from when the task finished. One object per task, so a re-run of the same task ID overwrites it.
- Object metadata: `taskId`, `status` (the task's final status).
- Written by `TaskCoordinator` in the `finally` of the task run, for a run that finished and for one that failed once its agent config was resolved (`error` is then set). Before that change, only runs that finished had a record. A write failure is logged and doesn't fail the task.

## Record (JSON, `AgentTelemetry` in `apps/control-plane/src/agent.ts`)

| Field | Type | Notes |
|---|---|---|
| `taskId` | string | |
| `model` | string | The Claude model ID asked for: `GANTRY_MODEL`, or `model` in `agent-config.json` (`claude-opus-5-5`). Before ADR 0005, records held a Gemini ID such as `gemini-2.5-flash`. |
| `effort` | string | Effort level asked for: `GANTRY_EFFORT`, or `effort` in `agent-config.json`. Added with ADR 0006; older records lack it. |
| `agentConfigVersion` | string | `version` from `apps/control-plane/agent-config.json`. Added with ADR 0006; older records lack it. |
| `agentConfigHash` | string | 16 hex digits identifying the config the run used, after overrides (ADR 0006). Added with ADR 0006; older records lack it. |
| `totalTokens` | number | All billed tokens: input, output, cache writes and cache reads, summed over every model call. Since the cost fields were added it also counts a refused attempt that a server-side fallback re-ran; before, only the attempt that answered. |
| `inputTokens` | number | Uncached input tokens. Added with the cost fields; older records lack them. |
| `outputTokens` | number | Output tokens, thinking included. |
| `cacheWriteTokens` | number | Tokens written to the prompt cache. Gantry asks for 5-minute caching only. |
| `cacheReadTokens` | number | Tokens read from the prompt cache. |
| `costUsd` | number \| null | What the run cost in USD, from the token split and `priceTableVersion`'s prices, each attempt at the prices of the model that ran it. Null when a model, tier or speed isn't in that table. List prices: no discounts or credits. |
| `priceTableVersion` | string | `version` of `apps/control-plane/pricing.json` used for `costUsd`. To re-price old runs, check out that version of the table. |
| `stepsCount` | number | Agent loop steps used |
| `commitSha` | string \| null | Commit the sandbox checked out; null with no repo. With `patch`, it says exactly what the diff applies to. Optional: older records lack it. |
| `instructionFiles` | object | The target repo's instruction files, which the system prompt tells the agent to read: a map from path (`AGENTS.md`, `CLAUDE.md`, at the repo root) to the lowercase hex SHA-256 of that file, read through `/file/read` right after checkout, before setup. A file that isn't there has no key, so a repo with neither (or a task with no repo) records `{}`. The hash is of the UTF-8 text `/file/read` returns: for a UTF-8 file under 1 MiB, the same as `sha256sum` of the file at `commitSha`. Only hashes, not content: the text is untrusted and `commitSha` says where to find it (`git show <commitSha>:AGENTS.md`). Absent on a run that failed before the files were read. Optional: older records lack it. |
| `patch` | string | Final diff from the sandbox (`git add --all --intent-to-add && git diff HEAD`), so files the agent created or deleted are included. Records written before ADR 0007 used `git diff` and left deleted files out. |
| `verification` | `"unverified"` \| `"pending"` | See `GLOSSARY.md`. `pending` doesn't mean the check is outstanding: when `redGreen` is there, read the outcome from `redGreen.result`. |
| `redGreen` | object | The factory's own red-green check, below. Optional: older records lack it. |
| `testCommand` | string \| null | `test:` from `.gantry.yml` |
| `startedAt` | string | ISO-8601 UTC: when the task's `/start` was accepted. Added with the cost fields; older records lack it. |
| `completedAt` | string | ISO-8601 UTC |
| `durationMs` | number | `completedAt` minus `startedAt`: setup, the agent loop and the final diff. |
| `error` | object | Set only on a run that failed: `kind` and `message`, below. Absent on a run that finished. Optional: older records lack it. |

`error` (a failed run). The record's other fields are what the run had when it failed: tokens and steps so far, `patch` so far (empty if the agent loop hadn't started or the sandbox couldn't produce it), `verification` `"unverified"` and a `redGreen` with result `unverified`.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"setup"` \| `"sandbox"` \| `"model"` \| `"internal"` | `setup`: an invalid `.gantry.yml` or a setup command that exited non-zero. `sandbox`: the sandbox service failed (create, exec, file, network lock). `model`: the model call failed or the model declined. `internal`: anything else, a bug in the factory. Hitting the turn or token budget isn't a failure: that run finishes with what it has and no `error`. |
| `message` | string | The error, cut at 4,000 characters. A setup failure carries the tail of the command's stderr, which comes from the target repo. |

`redGreen` (`RedGreenReport` in `apps/control-plane/src/redGreen.ts`):

| Field | Type | Notes |
|---|---|---|
| `result` | `"passed"` \| `"failed"` \| `"unverified"` | `passed`: the red test failed on `commitSha`, then it and `testCommand` passed on `patch`. `failed`: the final change didn't pass, or the issue is labeled `bug` and no red test was confirmed (then `redTestCommand` is null). `unverified`: nothing to check against; `reason` says why. |
| `reason` | string \| null | Why the result isn't `passed`. Can hold text the agent wrote. |
| `redTestCommand` | string \| null | The agent's command for the red test, cut at 500 characters. Null if none was confirmed. |
| `redTestFiles` | string[] | The red test's files, as the agent submitted them. |
| `redExitCode` | number \| null | The red test on the original code. Never 0. |
| `greenExitCode` | number \| null | The red test in the last check. |
| `suiteExitCode` | number \| null | `testCommand` in the last check. Null if the red test failed first. |
| `fixRetries` | number | Failed checks sent back to the agent, at most 2. |
| `redTestModified` | boolean | The agent changed a red test file after submitting it. The factory put it back. |

Fields added to v1 are optional for readers: records written before they existed don't have them. Adding a field is a v1 change; renaming, removing or retyping one needs v2.

## Planned

ADR 0001 rollout step 5 moves this to Parquet. That will be v2: a new prefix or format, not an in-place change to v1 files.
