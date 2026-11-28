import type Anthropic from "@anthropic-ai/sdk";
import rawPricing from "../pricing.json";

/**
 * What a run cost. Token counts come from each Messages API response's `usage`; prices come from
 * `apps/control-plane/pricing.json`, a versioned table, so a record keeps the version it was priced
 * with and old runs still reconcile after prices change. See docs/telemetry.md.
 */

/** USD per million tokens for one model. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

export interface PriceTable {
  version: string;
  models: Record<string, ModelPrice>;
}

export const PRICE_TABLE: PriceTable = rawPricing;

/** Tokens summed over a run, by kind. Input excludes cache reads and writes, as the API reports it. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the prompt cache (5-minute and 1-hour TTLs together). */
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

/**
 * One billed sampling attempt. A turn is usually one attempt; with server-side refusal fallbacks a
 * declined attempt and the fallback attempt that served the turn are billed separately, each at its
 * own model's prices.
 */
interface Attempt {
  model: string;
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

/**
 * Adds up a run's usage and cost, one response at a time. Cost is null as soon as any attempt ran
 * on a model the table doesn't price: a wrong number is worse than none.
 */
export class UsageMeter {
  private usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
  private cost: number | null = 0;

  constructor(private readonly table: PriceTable = PRICE_TABLE) {}

  /** Records one response. `requestedModel` prices attempts whose usage doesn't name a model. */
  add(usage: Anthropic.Beta.BetaUsage, requestedModel: string): void {
    // The table holds standard-tier, standard-speed prices only.
    const offTable = usage.speed === "fast" || (usage.service_tier != null && usage.service_tier !== "standard");
    if (offTable) this.cost = null;
    for (const attempt of attemptsOf(usage, requestedModel)) {
      this.usage.inputTokens += attempt.input;
      this.usage.outputTokens += attempt.output;
      this.usage.cacheWriteTokens += attempt.cacheWrite5m + attempt.cacheWrite1h;
      this.usage.cacheReadTokens += attempt.cacheRead;

      const price = this.table.models[attempt.model];
      if (!price || this.cost === null) {
        this.cost = null;
        continue;
      }
      this.cost +=
        (attempt.input * price.input +
          attempt.output * price.output +
          attempt.cacheWrite5m * price.cacheWrite5m +
          attempt.cacheWrite1h * price.cacheWrite1h +
          attempt.cacheRead * price.cacheRead) /
        1_000_000;
    }
  }

  get tokens(): TokenUsage {
    return { ...this.usage };
  }

  get totalTokens(): number {
    const u = this.usage;
    return u.inputTokens + u.outputTokens + u.cacheWriteTokens + u.cacheReadTokens;
  }

  /** USD, rounded to a millionth of a dollar; null when a model wasn't in the table. */
  get costUsd(): number | null {
    return this.cost === null ? null : Math.round(this.cost * 1_000_000) / 1_000_000;
  }

  get priceTableVersion(): string {
    return this.table.version;
  }
}

/**
 * The billed attempts in one response. `usage.iterations`, when present, lists every attempt
 * (a refused attempt and the fallback that served the turn included); top-level usage covers only
 * the attempt that produced the returned message. Compaction entries aren't sampling attempts and
 * Gantry doesn't use compaction, so they're skipped.
 */
function attemptsOf(usage: Anthropic.Beta.BetaUsage, requestedModel: string): Attempt[] {
  const iterations = (usage.iterations ?? []).filter(
    (i): i is Anthropic.Beta.BetaMessageIterationUsage | Anthropic.Beta.BetaFallbackMessageIterationUsage =>
      i.type === "message" || i.type === "fallback_message"
  );
  const entries = iterations.length > 0 ? iterations : [usage];
  return entries.map((e) => {
    const written = e.cache_creation_input_tokens ?? 0;
    // Gantry only asks for 5-minute caching; without the TTL breakdown, count every write as 5m.
    const oneHour = e.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    return {
      model: ("model" in e && e.model) || requestedModel,
      input: e.input_tokens,
      output: e.output_tokens,
      cacheWrite5m: written - oneHour,
      cacheWrite1h: oneHour,
      cacheRead: e.cache_read_input_tokens ?? 0
    };
  });
}
