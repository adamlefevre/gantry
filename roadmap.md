# Roadmap

What this repo is working on, in what order. Read it before starting work and update it in the pull request that finishes the work.

- Issues hold the detail; this file holds one line per task, linked to its issue if it has one.
- Finished tasks move to **Done** with their date and pull request.
- Only the owner sets epics, sprint dates and priorities. Anything unknown is written as `**Question:**`, never guessed.

## Current epic: rollout step 4, the factory decides whether a change works

**Goal:** the factory, not the agent, decides whether a change works, and every run ends in an explicit outcome that says what happens next. Rollout steps: [ADR 0001](docs/adr/0001-software-factory-for-any-repo.md). Design and slices: [rollout step 4 plan](docs/design-notes/04-rollout-step-4-plan.md).

The file tools (slice 2) and the smallest red-green are built. Still to do from the plan:

- [ ] Move the sandbox client to the Durable Object (slice 1)
- [ ] Outer loop and checkpoints (slice 3)
- [ ] Resume an interrupted run (slice 4; [#47](https://github.com/adamlefevre/gantry/issues/47) is a run that died this way)
- [ ] Separate stages, each with its own prompt and budget (rest of slice 5)
- [ ] Record a run outcome and export the trace ([#19](https://github.com/adamlefevre/gantry/issues/19))
- [ ] Reviewer stage (slice 6; [#37](https://github.com/adamlefevre/gantry/issues/37) proposes separate security and acceptance reviewers)

**Question:** Is step 4 still the current epic, or is it the local model work in [#44](https://github.com/adamlefevre/gantry/issues/44)? [#44](https://github.com/adamlefevre/gantry/issues/44) says to wait for step 4 between its phases 2 and 3.

## Current sprint

**Dates:** **Question:** When does the sprint start and end?

**Question:** Which tasks belong in this sprint?

## Next

Grouped by theme, not by priority.

Ready for an agent:

- [ ] [#49](https://github.com/adamlefevre/gantry/issues/49) Add a `.gantry.yml` so runs on this repo are verified

Run gantry on a local open-weights coding model ([#44](https://github.com/adamlefevre/gantry/issues/44)), in order:

- [ ] [#26](https://github.com/adamlefevre/gantry/issues/26) Phase 2: eval set of 20 to 40 replayable tasks
- [ ] [#27](https://github.com/adamlefevre/gantry/issues/27) Phase 3: open-weights runner, run on the eval set (also waits for rollout step 4)
- [ ] [#28](https://github.com/adamlefevre/gantry/issues/28) Phase 4: train the harness against the eval set
- [ ] [#29](https://github.com/adamlefevre/gantry/issues/29) Phase 5: decide on hardware and a LoRA

Not triaged yet:

- [ ] [#32](https://github.com/adamlefevre/gantry/issues/32) Advisor model pairing for the gantry agent
- [ ] [#35](https://github.com/adamlefevre/gantry/issues/35) Check the agent's work before a run ends
- [ ] [#36](https://github.com/adamlefevre/gantry/issues/36) Evaluate Pydantic's Monty as a light Python sandbox
- [ ] [#43](https://github.com/adamlefevre/gantry/issues/43) Accept a per-task agent config on the start route
- [ ] [#48](https://github.com/adamlefevre/gantry/issues/48) Start a run from an error-monitor alert

After step 4: write telemetry as Parquet, plus an analytics view (rollout step 5).

**Question:** Is rollout step 5 still wanted? gantry-lakehouse now builds Parquet tables from the JSON telemetry.

## Done

Newest first. Keep about ten; older entries stay in git history.

- 2026-12-25: Call the model through Vercel AI Gateway ([PR 50](https://github.com/adamlefevre/gantry/pull/50))
- 2026-12-24: Add REVIEW.md for AI code review ([PR 46](https://github.com/adamlefevre/gantry/pull/46))
- 2026-12-23: Add a gantry CLI over the control-plane API ([#20](https://github.com/adamlefevre/gantry/issues/20), [PR 45](https://github.com/adamlefevre/gantry/pull/45))
- 2026-12-23: Record the target repo's instruction files with each run ([#21](https://github.com/adamlefevre/gantry/issues/21), [PR 42](https://github.com/adamlefevre/gantry/pull/42))
- 2026-12-23: Allow Gantry to work on its own repo ([PR 41](https://github.com/adamlefevre/gantry/pull/41))
- 2026-12-23: Write telemetry for failed runs ([#18](https://github.com/adamlefevre/gantry/issues/18), [PR 40](https://github.com/adamlefevre/gantry/pull/40))
- 2026-12-22: Verify changes with factory-run red-green ([PR 39](https://github.com/adamlefevre/gantry/pull/39))
- 2026-12-14: Lock the sandbox's network before the agent runs ([PR 33](https://github.com/adamlefevre/gantry/pull/33))
- 2026-12-10: Cap whole-file reads and command output ([PR 31](https://github.com/adamlefevre/gantry/pull/31))
- 2026-12-03: Run the agent at medium effort by default ([PR 30](https://github.com/adamlefevre/gantry/pull/30))
