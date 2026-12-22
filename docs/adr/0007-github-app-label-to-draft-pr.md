# 0007: A GitHub App turns a labeled issue into a draft PR

- Status: Proposed
- Date: 2026-11-29
- Rollout step 3 of ADR 0001. It builds on the repo allowlist and spend caps (PRs #12, #13) and the threat model's fix 5 ("design the PR gate into step 3").

## Context

Until now a task started only from `POST /api/tasks/:id/start`, and its result was a patch in R2. ADR 0001 decision 3 said repo access would go through a GitHub App: a `ready-for-agent` label starts a task, and the control plane, not the sandbox, creates the branch, commit and PR.

Three things shape how:
- **The issue text is untrusted**, and so is everything the agent writes from it. The agent's code runs in the sandbox, so the sandbox must never hold a token that can push.
- **GitHub retries are manual but real.** A "Redeliver" in the App's settings, or two label events close together, must not start two runs.
- **Nothing verifies a change yet.** Red-green is rollout step 4, so every PR this step opens is unverified.

## Decisions

1. **One webhook route, authenticated by GitHub's signature.**
   - `POST /webhooks/github` sits outside `/api` (GitHub can't send the bearer token). It checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `GITHUB_WEBHOOK_SECRET`) with WebCrypto's constant-time verify, before it parses anything. Bodies over 1 MiB are refused.
   - It fails closed: without the webhook secret, the App ID and the private key, it answers 503 and starts nothing.
   - It acts only on `issues` events with action `labeled`, when the label is `GANTRY_TRIGGER_LABEL` (default `ready-for-agent`, matched without regard to case), on an open issue, in a repo on `GANTRY_ALLOWED_REPOS`. Anything else gets a 200 with the reason, or a 403 for a repo off the list, so the App's delivery log says why.
   - Who may start a task is whoever may label issues in the repo: triage access or more. Opening an issue isn't enough.

2. **One Durable Object per issue, and idempotent starts.**
   - The task ID is `gh-<owner>-<repo>-<issue>`, lowercased, so every delivery about an issue meets in one Durable Object.
   - The object records each delivery ID it starts on (or ignores because the issue is already running) in a `webhook_deliveries` table, and ignores that ID if it comes again. A start that fails (the App isn't installed on the repo, GitHub rate-limits) isn't recorded, so redelivering it after the fix retries.
   - A new label event after a run has finished starts a new run, with its own branch and draft PR. Removing and re-adding the label is how a person asks for another try.
   - The object takes webhook starts only on an internal path, `/webhook-start`, that the Worker's router never forwards. A caller of `/api/tasks/:id/start` can't ask for a PR or name an installation.

3. **Installation tokens are narrow and stay in the Worker.**
   - The Worker signs an RS256 app JWT with the App's private key (GitHub's PKCS#1 PEM, wrapped to PKCS#8 for WebCrypto, or PKCS#8 as is) and trades it for an installation token per use, each limited to the one repo:
     - reading the issue: `issues: read`;
     - opening the PR: `contents: write`, `pull_requests: write`.
   - The App itself is granted only Contents (read and write), Pull requests (read and write), Issues (read) and Metadata (read), and subscribes only to Issues events. No Workflows, Actions, Administration or Secrets permission.
   - No token, key or secret goes to the sandbox. ADR 0001's read-only clone token for the sandbox isn't needed yet, since gantry-lakehouse is public; it waits for the first private target repo.

4. **The Worker builds the commit through the Git Data API, not `git push`.**
   - Before the sandbox is terminated, the agent loop reads what changed (`git diff HEAD --raw` and `--numstat` after `git add --all --intent-to-add`, then `/file/read` for each changed file).
   - The Worker then creates a tree on top of the checked-out commit's tree, a commit whose parent is that commit, a new branch `gantry/issue-<n>-<run start time>`, and the PR. It only ever creates a branch, so it can't move one a person is using.
   - It refuses, rather than leaves out, a change it can't commit faithfully as text: symlinks, submodules, binary files, files over 1 MiB, text that isn't UTF-8, paths that aren't plain relative paths, anything in `.git/`, and **anything under `.github/workflows/`** (code that would run in the target repo's CI is a person's job, and the App has no Workflows permission). It also refuses a checkout the agent committed to itself. The reasons go on the task row as `pr_error`, and the task fails.
   - A run with no changes resolves with no PR.

5. **Every PR is a draft, for now.** (Later: red-green now runs, and the body gives its result instead of saying nothing verified the change. PRs are still always drafts. A failed check opens no PR: it comments on the issue and relabels it `ready-for-human`, so the App now needs Issues read and write, through its own narrow token.)
   - The body starts `Fixes #<n>`, says plainly that nothing has verified the change, and records the task ID, base commit, model, agent-config version, verification and cost. It quotes nothing from the issue, and `@` in the title is defused, so the PR pings nobody.
   - Step 4's run outcomes then pick the PR's form: `success` a ready PR, `manual` a draft labeled unverified, `flawed` a comment and the `ready-for-human` label.

## Consequences

- The task row gains `trigger`, `webhook_delivery_id`, `installation_id`, `pr_url`, `pr_number`, `pr_branch` and `pr_error`. The telemetry contract (`docs/telemetry.md`) doesn't change.
- The patch command is now `git diff HEAD`, not `git diff`. `git add --all` stages deletions, so the old command left deleted files out of the patch.
- The agent's code now runs in the target repo's CI when the PR opens, since the branch is in the same repo. A `pull_request` workflow there must not hold secrets (gantry-lakehouse's live R2 job already runs only outside `pull_request`, in its `r2-live` environment).
- A Durable Object evicted mid-run still loses the run, and now its PR too. Resumable runs are step 4.
- A failed run says why on the task row only; it doesn't comment on the issue yet. That needs `issues: write`, and belongs with step 4's relabel.
- Setting it up is in `docs/github-app.md`.
