# What to look for in review

One person merges everything here, so a comment has to be worth stopping for. Gantry runs code written
from issues anyone can open, then opens pull requests. What hurts most: that code reaching a secret, a
change called verified when it isn't, and work or failures that vanish without a trace.

## Risk levels

**The owner reads the diff** (say so in the summary when a change touches one of these):

- Who can start a run, and on what: `index.ts`, `webhook.ts`, `repoPolicy.ts`, `taskInput.ts` (all in
  `apps/control-plane/src/`), `wrangler.jsonc`
- Tokens and what gets committed: `githubApp.ts`, `workspaceChanges.ts`, `pullRequest.ts`, `issueReport.ts`
- The verdict: `redGreen.ts`
- The sandbox: `services/execution-sandbox/service.py`
- `.github/workflows/`, `requirements.lock`
- Any pull request Gantry opened itself. This repo has no `.gantry.yml`, so they are all unverified.

**An AI review is enough:** the rest of `apps/control-plane/src/`, `agent-config.json`, `pricing.json`,
`scripts/`.

**CI is enough:** `docs/` except `docs/telemetry.md`, and Dependabot bumps that keep the commit pin.

## Always blocks a merge

The safety rules in `AGENTS.md` block. Also:

- **A check that passes when its setting is missing.** Auth, the repo allowlist, the webhook signature
  and the network lock all refuse when unset or failing (ADR 0007).
- **A secret in reach of the sandbox**, a log, telemetry, a PR body or an issue comment.
- **Work or a failure that gets lost.** Follow added, changed, deleted and renamed files through to the
  patch and the PR, and a failed run through to the task row and telemetry. Deleted files were missing
  from every patch until #24, and failed runs left no record until #40.
- **A result that says `passed` without the red test failing first** and then both checks passing on the
  exact change that ships.
- **A run with no limit** on turns, tokens or time.
- **One side of a contract changed alone.** The sandbox API lives in the three files `CLAUDE.md` names.
  For telemetry, follow `docs/telemetry.md`: a new optional field stays v1; renaming, removing or
  retyping one needs v2.

## Skip

- Anything the type-check or tests already catch, and style opinions.
- `third_party/`, `package-lock.json` and `docs/design-notes/`.
- Limits an ADR or the PR body already states, such as a run lost when its Durable Object is evicted.

## How to report

- Start with a count, such as "2 important, 1 nit", or say plainly that nothing needs fixing.
- Every finding gives the file and line, the input or state that triggers it, and what goes wrong. If
  you ran something, show the output. Without a concrete failure, leave it out.
- **Important** means it matches "Always blocks a merge", or ordinary use of this repo would hit it. A rare
  mix of events, a dropped connection, extra hardening or a missing test is a **nit**.
- At most five important findings, worst first, and three nits, listed separately. If you had to leave
  some out, say how many.
- Name the class of bug once with every place it occurs, not one finding per line.
- Review at most three rounds. Rounds two and three look only at what changed and whether earlier
  findings are fixed. If the third still finds something important, say the approach needs rethinking.
