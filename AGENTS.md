# Project Context: Gantry, a software factory

## Architecture & Goals
Gantry is an open-source agentic software factory: label an issue in any GitHub repo and get back a verified PR.
1. **Control plane:** a TypeScript Cloudflare Worker with one Durable Object per task. It runs our own coding-agent loop (Claude, through the Anthropic SDK) and streams progress over WebSockets.
2. **Execution sandbox:** a Modal FastAPI service that creates an isolated sandbox per task, with the target repo checked out. It is a dumb execution layer.
3. **Verification:** the factory, not the agent, decides whether a change works (red-green, driven by the target repo's `.gantry.yml`; `apps/control-plane/src/redGreen.ts`). See `docs/adr/0001-software-factory-for-any-repo.md`.
4. **Telemetry:** every task writes a telemetry record to R2. The lakehouse that stores and compacts it lives in a separate repo, [gantry-lakehouse](https://github.com/adamlefevre/gantry-lakehouse), which is also the factory's first target repo. The record and path layout are a versioned contract: `docs/telemetry.md`. See `docs/adr/0003-lakehouse-in-its-own-repo.md`.
5. **GitHub App:** labeling an issue `ready-for-agent` starts a task, and the Worker commits the result and opens a draft PR. The sandbox never holds a GitHub token. See `docs/adr/0007-github-app-label-to-draft-pr.md` and `docs/github-app.md`.
6. **CI/CD:** GitHub Actions runs the type-check and the offline control-plane tests.

## Repository Layout
```text
gantry/
├── apps/
│   └── control-plane/             # TypeScript: Cloudflare Worker + Durable Object
│       ├── wrangler.jsonc
│       ├── src/
│       │   ├── index.ts           # Worker router: /api/tasks/:id/{start,status,steps,ws}, /webhooks/github
│       │   ├── webhook.ts         # GitHub App webhook: a labeled issue starts a task (ADR 0007)
│       │   ├── githubApp.ts       # App JWT and narrow installation tokens
│       │   ├── redGreen.ts        # Red-green: confirms the red test, then checks the fix
│       │   ├── issueReport.ts     # Red-green failed: comments on the issue and relabels it
│       │   ├── pullRequest.ts     # Commits the agent's changes and opens a draft PR
│       │   ├── TaskCoordinator.ts # Durable Object: task state (SQLite), WebSockets, telemetry
│       │   ├── agentConfig.ts     # Loads and validates agent-config.json (ADR 0006)
│       │   └── agent.ts           # Agent loop (Anthropic SDK) calling the sandbox API
│       └── tests/                 # Offline Vitest + Miniflare tests
├── services/
│   └── execution-sandbox/
│       └── service.py             # Modal FastAPI app: per-task sandboxes with the target repo cloned
├── tests/
│   └── mock-modal-server.ts       # Mock sandbox API used by the control-plane tests
├── docs/
│   ├── adr/                       # Architecture decision records
│   ├── agents/                    # Issue tracker, triage labels, domain-doc conventions
│   ├── design-notes/              # Historical design context
│   └── telemetry.md               # Telemetry contract with gantry-lakehouse
├── GLOSSARY.md                    # Domain vocabulary
├── Makefile                       # Central orchestrator
├── .env.example                   # Template for secrets
└── AGENTS.md                      # Agent context & instructions
```

## Safety & Compliance Rules
- NEVER hardcode secrets or corporate identifiers.
- Worker secrets go through `wrangler secret put` (or `.dev.vars` locally); sandbox secrets through `modal.Secret`. Model API keys stay in the Worker and never reach the sandbox.
- The control plane writes to R2 only through the `GANTRY_BUCKET` binding, and only under `telemetry/` (see `docs/telemetry.md`).
- Target-repo content (issues, `.gantry.yml`, code) is untrusted. It runs only inside the sandbox.
- Tests stay offline: Miniflare plus the mock Modal, GitHub and Anthropic servers. No test may call a real external service.

## Roadmap

Read `roadmap.md` before starting work. In the pull request that finishes a task, move it to Done with the date and PR link. Don't set epics, sprint dates or priorities yourself; write a `**Question:**` for the owner.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `adamlefevre/gantry` via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
