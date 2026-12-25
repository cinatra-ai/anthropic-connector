// The statement core reads through `readPricing` on the registered
// `llm-provider-surface` (cinatra-ai/cinatra#5066), read here the way core
// reads it: from the surface that register(ctx) publishes. The table below is
// the pin: an accidental edit of a price fails this file.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import manifest from "../../package.json";
import { CLAUDE_MODELS } from "../index";
import { register } from "../register";

// Every model the connector offers. Each states the batch multiplier and nothing
// else: the text price comes from the price list.
const PINNED = [
  "claude-opus-5-6",
  "claude-opus-4-7",
  "claude-opus-4",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-3-7-sonnet-latest",
  "claude-3-5-haiku-latest",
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
  it("states exactly the batch multiplier 0.5 for the pinned models", () => {
    expect(statedPrices()()).toEqual(PINNED.map((model) => ({ model, batchMultiplier: 0.5, asOf: "2026-08-09" })));
  });

  it("states no text rate, so the price list stays in charge of the text price", () => {
    for (const entry of statedPrices()()) {
      expect(Object.keys(entry).sort()).toEqual(["asOf", "batchMultiplier", "model"]);
    }
  });

  it("states every model the picker or the manifest offers, once", () => {
    const offered: readonly string[] = [...new Set<string>([...CLAUDE_MODELS, ...manifest.cinatra.llmProvider.models.allowed])];
    const stated = statedPrices()().map((price) => price.model);
    expect(new Set(stated).size).toBe(stated.length);
    expect([...stated].sort()).toEqual([...offered].sort());
  });

  it("answers new objects on every read, so one reader cannot change what the next one gets", () => {
    const read = statedPrices();
    const first = read();
    first[0].batchMultiplier = 9;
    first.length = 0;
    expect(read()).toHaveLength(PINNED.length);
    expect(read()[0].batchMultiplier).toBe(0.5);
  });

  // CI skips the type check here, so this pins what keeps the file valid on a
  // host SDK older than the `readPricing` member.
  it("takes no type from the host SDK", () => {
    expect(readFileSync(new URL("../model-prices.ts", import.meta.url), "utf8")).not.toContain("@cinatra-ai/");
  });
});
