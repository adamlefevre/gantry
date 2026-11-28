import { describe, it, expect } from "vitest";
import { PRICE_TABLE, UsageMeter } from "../src/pricing";
import pricingFile from "../pricing.json";

const usage = (u: Record<string, unknown>) =>
  ({ cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...u }) as any;

describe("pricing table", () => {
  it("has a version and positive prices for the checked-in model", () => {
    expect(PRICE_TABLE.version).toBe(pricingFile.version);
    expect(PRICE_TABLE.version.length).toBeGreaterThan(0);
    const opus = PRICE_TABLE.models["claude-opus-5-5"];
    expect(opus).toEqual({ input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 });
    for (const [model, price] of Object.entries(PRICE_TABLE.models)) {
      for (const value of Object.values(price)) expect(value, model).toBeGreaterThan(0);
    }
  });
});

describe("UsageMeter", () => {
  it("sums the token split over turns and prices it", () => {
    const meter = new UsageMeter();
    meter.add(usage({ input_tokens: 1_000_000, output_tokens: 0 }), "claude-opus-5-5");
    meter.add(usage({ input_tokens: 0, output_tokens: 100_000, cache_read_input_tokens: 2_000_000 }), "claude-opus-5-5");
    expect(meter.tokens).toEqual({ inputTokens: 1_000_000, outputTokens: 100_000, cacheWriteTokens: 0, cacheReadTokens: 2_000_000 });
    expect(meter.totalTokens).toBe(3_100_000);
    // $4 input + $2 output + $0.40 cache reads.
    expect(meter.costUsd).toBeCloseTo(6.4, 6);
    expect(meter.priceTableVersion).toBe(PRICE_TABLE.version);
  });

  it("prices 1-hour cache writes at their own rate, and the rest as 5-minute writes", () => {
    const meter = new UsageMeter();
    meter.add(
      usage({
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 3_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 2_000_000, ephemeral_1h_input_tokens: 1_000_000 },
      }),
      "claude-opus-5-5"
    );
    expect(meter.tokens.cacheWriteTokens).toBe(3_000_000);
    expect(meter.costUsd).toBeCloseTo(2 * 5 + 8, 6);
  });

  it("bills every attempt of a fallback turn at the model that ran it", () => {
    const meter = new UsageMeter();
    // Top-level usage covers only the fallback attempt; iterations list both.
    meter.add(
      usage({
        input_tokens: 1_000_000,
        output_tokens: 0,
        iterations: [
          { type: "message", model: "claude-opus-5-5", input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
          { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
        ],
      }),
      "claude-opus-5-5"
    );
    expect(meter.tokens.inputTokens).toBe(2_000_000);
    expect(meter.costUsd).toBeCloseTo(4 + 5, 6);
  });

  it("leaves the cost null for a model the table doesn't price, but still counts tokens", () => {
    const meter = new UsageMeter();
    meter.add(usage({ input_tokens: 10, output_tokens: 5 }), "claude-opus-5-5");
    meter.add(usage({ input_tokens: 10, output_tokens: 5 }), "claude-unknown-9");
    meter.add(usage({ input_tokens: 10, output_tokens: 5 }), "claude-opus-5-5");
    expect(meter.costUsd).toBeNull();
    expect(meter.totalTokens).toBe(45);
  });

  it("leaves the cost null for fast mode or a non-standard tier, which the table doesn't cover", () => {
    const fast = new UsageMeter();
    fast.add(usage({ input_tokens: 10, output_tokens: 5, speed: "fast" }), "claude-opus-5-5");
    expect(fast.costUsd).toBeNull();
    const batch = new UsageMeter();
    batch.add(usage({ input_tokens: 10, output_tokens: 5, service_tier: "batch" }), "claude-opus-5-5");
    expect(batch.costUsd).toBeNull();
    const standard = new UsageMeter();
    standard.add(usage({ input_tokens: 10, output_tokens: 5, service_tier: "standard", speed: "standard" }), "claude-opus-5-5");
    expect(standard.costUsd).toBeCloseTo(0.00014, 8);
  });
});
