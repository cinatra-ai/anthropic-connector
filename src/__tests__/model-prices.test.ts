// The statement core reads through `readPricing` on the registered
// `llm-provider-surface` (cinatra-ai/cinatra#5066), read here the way core
// reads it: from the surface that register(ctx) publishes. The table below is
// the pin: an accidental edit of a price fails this file.

import { describe, expect, it } from "vitest";

import { CLAUDE_MODELS } from "../index";
import { register } from "../register";

// model, input, output, cached input (USD per million tokens), batch multiplier, as of
const PINNED = [["claude-opus-4", 15, 75, 1.5, 0.5, "2026-06-08"]] as const;

const RATE_FIELDS = [
  "inputPerMillion",
  "outputPerMillion",
  "cachedInputPerMillion",
  "perImageUsd",
  "batchMultiplier",
];

type Price = Record<string, unknown> & { model: string; asOf: string };

function statedPrices(): () => Price[] {
  let surface: { readPricing?: () => Price[] } | undefined;
  register({
    capabilities: {
      registerProvider: (capability: string, provider: { impl: typeof surface }) => {
        if (capability === "llm-provider-surface") surface = provider.impl;
      },
      resolveProviders: () => [],
    },
    ui: { registerSetupSurface: () => {}, registerSettingsSurface: () => {}, registerAction: () => {} },
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      capture: async () => {},
      captureDirectory: (channel: string) => `/logs/${channel}`,
    },
  } as never);
  const read = surface?.readPricing;
  if (!read) throw new Error("the llm-provider-surface states no prices");
  return () => read();
}

describe("readPricing: the prices this connector states", () => {
  it("states exactly the pinned rates", () => {
    expect(statedPrices()()).toEqual(
      PINNED.map(([model, inputPerMillion, outputPerMillion, cachedInputPerMillion, batchMultiplier, asOf]) => ({
        model,
        inputPerMillion,
        outputPerMillion,
        cachedInputPerMillion,
        batchMultiplier,
        asOf,
      })),
    );
  });

  it("states only models the connector offers", () => {
    const offered: readonly string[] = CLAUDE_MODELS;
    for (const { model } of statedPrices()()) expect(offered).toContain(model);
  });

  it("gives entries core accepts: known fields, positive finite numbers, a date, one entry per model", () => {
    const prices = statedPrices()();
    expect(prices.length).toBeGreaterThan(0);
    expect(new Set(prices.map((price) => price.model)).size).toBe(prices.length);
    for (const { model, asOf, ...rates } of prices) {
      expect(model).not.toBe("");
      expect(Number.isNaN(Date.parse(asOf))).toBe(false);
      for (const [field, value] of Object.entries(rates)) {
        expect(RATE_FIELDS).toContain(field);
        expect(typeof value === "number" && Number.isFinite(value) && value > 0).toBe(true);
      }
      // Core prices a text call only from an entry that has both rates.
      if (rates.outputPerMillion !== undefined) expect(rates.inputPerMillion).toBeDefined();
      if (rates.batchMultiplier !== undefined) expect(rates.batchMultiplier).toBeLessThanOrEqual(1);
    }
  });

  it("answers a fresh copy, so one reader cannot change what the next one gets", () => {
    const read = statedPrices();
    const first = read();
    first[0].inputPerMillion = 999;
    first.length = 0;
    expect(read()[0].inputPerMillion).toBe(PINNED[0][1]);
  });
});
