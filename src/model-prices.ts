// The prices this connector states for its models: `readPricing` on its
// `llm-provider-surface` (cinatra-ai/cinatra#5066). US dollars per million
// tokens; `batchMultiplier` is the share of the synchronous rate that
// asynchronous batch work costs. A static statement: no network call, no
// credential, no schedule.
//
// The numbers are those of core's own price tables
// (packages/metric-cost-api/src/pricing/index.ts) at core commit 4cab770f4.
// `asOf` is the day core's table last wrote the row; it is not a new reading of
// the provider's price page.
//
// A model core's table has no price for is left out: core then reads its price
// list for it.

import type { LlmProviderSurface } from "@cinatra-ai/sdk-extensions";

type StatedPrices = ReturnType<NonNullable<LlmProviderSurface["readPricing"]>>;

const PRICES: Readonly<StatedPrices> = [
  { model: "claude-opus-4", inputPerMillion: 15, outputPerMillion: 75, cachedInputPerMillion: 1.5, batchMultiplier: 0.5, asOf: "2026-06-08" },
];

/** A fresh copy on every read, so a reader cannot change what the next one gets. */
export function readAnthropicModelPrices(): StatedPrices {
  return PRICES.map((price) => ({ ...price }));
}
