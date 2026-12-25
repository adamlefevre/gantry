# 0008: Call the model through Vercel AI Gateway

- Status: Proposed
- Date: 2026-12-24
- Amends: ADR 0005 (the loop and SDK stay; the deployed model is no longer necessarily Claude, and `ANTHROPIC_BASE_URL` is no longer only for tests)

## Decision

The deployed Worker points the Anthropic SDK at Vercel AI Gateway (`ANTHROPIC_BASE_URL`) and asks for `vercel/auto` (`GANTRY_MODEL`), both in `wrangler.jsonc`. The `ANTHROPIC_API_KEY` secret holds an AI Gateway key. `agent-config.json` keeps its Claude default, which tests and a direct-to-Anthropic deploy use.

## Consequences

- `vercel/auto` is a router. When this was written, the gateway's model list gave it `google/gemini-4-neon`, `openai/gpt-6.2-sol` and `google/gemini-helium`, and no Claude model.
- The loop still sends adaptive thinking, `output_config.effort` and `cache_control`. A five-turn tool loop against the gateway on 2026-12-24 accepted all three, took the thinking blocks back, and reported cache reads from the second turn. A real Gantry task has not been run.
- Server-side refusal fallbacks are off: they are only sent for listed Claude model IDs.
- A run's `costUsd` is null: responses name the model as `vercel/auto`, which `pricing.json` doesn't price.
- Issue text and repo contents go to Vercel and to whichever provider the router picks.
- A deploy of this change needs the gateway key in place first. With an Anthropic key, every run fails.
