// What this connector states about its models' prices: `readPricing` on its
// `llm-provider-surface` (cinatra-ai/cinatra#5066). Only what a price list does
// not carry: asynchronous batch work costs half the synchronous rate
// (`batchMultiplier`). No text price is stated, so core takes it from a price a
// person entered or from its price list. A static statement: no network call,
// no credential, no schedule.
//
// The multiplier is the one in core's own batch table
// (packages/metric-cost-api/src/pricing/index.ts) at core commit 4cab770f4, and
// `asOf` is the day core's table last wrote it. That table does not
// name `claude-opus-5-6`; its page states the same half price
// (https://platform.claude.com/docs/en/models/opus-5-6/overview, read on
// 2026-12-25). Core finds an entry by the exact model id.

// Declared here and not taken from the SDK's surface type: `readPricing` is a
// member of that type since SDK 2.13.0 only, and the declared `sdkAbiRange`
// starts below it.
type StatedBatchRate = { model: string; batchMultiplier: number; asOf: string };

const BATCH_MULTIPLIER = 0.5;
const AS_OF = "2026-08-09";

/**
 * The picker's models and the manifest's allowed models; the test keeps this
 * list in step with both.
 */
const MODELS = [
  "claude-opus-5-6",
  "claude-opus-4-7",
  "claude-opus-4",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-3-7-sonnet-latest",
  "claude-3-5-haiku-latest",
];

/** New objects on every read, so a reader cannot change what the next one gets. */
export function readAnthropicModelPrices(): StatedBatchRate[] {
  return MODELS.map((model) => ({ model, batchMultiplier: BATCH_MULTIPLIER, asOf: AS_OF }));
}
