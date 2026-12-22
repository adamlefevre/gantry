# Glossary

**Task**
One unit of work for the factory, identified by its task ID. It runs in one `TaskCoordinator` Durable Object and one sandbox session. A task is either an **issue task** or a **prompt task**.

**Issue task**
A task created from a GitHub issue (`{repo, issue}` or an issue URL). The issue's repo is what gets checked out, and the issue's title and body become the prompt.

**Prompt task**
A task created from free text (`{prompt, repoUrl?, ref?}`). It's mostly used for tests and manual runs.

**Run**
One execution of a task: checkout, setup, the agent loop, and the final diff (and, for a run the trigger label started, the draft PR). Starting the same task ID again, or relabeling its issue, starts a new run; the task row describes the latest one.

**`.gantry.yml`**
A per-repo config file at the target repo's root. `setup:` holds the commands that run before the agent starts. `test:` is the command that verifies the agent's work. `image:` is reserved. See ADR 0002.

**Setup command**
A command from `setup:` that runs inside the sandbox after checkout and before the agent loop. A non-zero exit fails the task.

**Test command**
The `test:` command. The agent can run it through the `runTests` tool, and the factory runs it itself in the green check.

**Verification**
Whether, and how, a run's result is checked by the factory rather than by the agent:
- `unverified`: there was nothing to check the change against. The repo has no test command, the agent said no test applies, or no red test was confirmed. An issue labeled `bug` in a repo with a test command fails instead of ending `unverified`.
- `pending`: the factory could check the change. The outcome is the **red-green result**, not this field, which telemetry v1 fixes to these two values.
- Avoid "verified" to mean "the agent said tests pass". The agent doesn't grade itself.

**Red test**
A test the agent writes before it changes anything else, and submits with `submitRedTest`. The factory confirms it by running it on the original code, where it must fail.

**Green check**
What the factory runs when the agent stops: it puts the red test's files back as submitted, then the red test and the full test command must both pass. A failure goes back to the agent at most twice.

**Red-green result**
`passed`, `failed` or `unverified`, with a reason: what the factory found, recorded on the task row, in telemetry and in the PR body. `failed` opens no PR: the issue gets a comment and the `ready-for-human` label.

**Trigger label**
The issue label that starts a task through the GitHub App's webhook: `ready-for-agent` by default (`GANTRY_TRIGGER_LABEL`). Whoever may label issues in the repo may start a run. See ADR 0007.

**Draft PR**
What a run started by the trigger label ends in when the agent changed something and red-green didn't fail: a branch `gantry/issue-<n>-<time>` and a draft pull request that gives the red-green result. Every PR is a draft, `passed` or not.
