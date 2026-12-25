// The key never leaves this connector in a text of the provider or of the runtime: a refusal
// can quote it, and so does the runtime's error about a key that cannot be sent as a
// request header (cinatra-ai/cinatra#6978).

import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

const MARK = "[API key]";

/**
 * The value with the key replaced in every string of it. An error is changed in place,
 * so it stays the same error with its class, status and code; the rest is copied.
 */
export function withoutKey<T>(value: T, apiKey: string | undefined): T {
  // A stored key can carry blanks around it. A request header drops them, so a text
  // quotes the key with or without them: the trimmed key is in both.
  const key = apiKey?.trim();
  if (!key) return value;
  const seen = new Set<unknown>();
  const clean = (part: unknown): unknown => {
    if (typeof part === "string") return part.split(key).join(MARK);
    if (part === null || typeof part !== "object" || seen.has(part)) return part;
    if (part instanceof Error) {
      seen.add(part);
      const error = part as Error & Record<string, unknown>;
      for (const name of ["message", "stack", "cause", "error", "reason"]) {
        const cleaned = clean(error[name]);
        // The message of an aborted call is read-only, so it is not assigned.
        if (cleaned !== error[name]) Object.defineProperty(error, name, { value: cleaned, configurable: true });
      }
      return part;
    }
    if (Array.isArray(part)) return part.map(clean);
    if (Object.getPrototypeOf(part) !== Object.prototype) return part;
    return Object.fromEntries(Object.entries(part).map(([name, inner]) => [name, clean(inner)]));
  };
  return clean(value) as T;
}

/**
 * The adapter with the key taken out of everything that leaves it: what a method throws,
 * what it answers (the state and the rows of a batch hold error texts too) and what a
 * stream reports to `onError`. Every method passes here, also one added later.
 */
export function guardExits(adapter: LlmProviderAdapter, apiKey: string | undefined): LlmProviderAdapter {
  const guard = <T extends object>(surface: T): T =>
    Object.fromEntries(
      Object.entries(surface).map(([name, member]) => [
        name,
        typeof member !== "function"
          ? member
          : async (...args: unknown[]) => {
              try {
                return withoutKey(await member(...args), apiKey);
              } catch (error) {
                throw withoutKey(error, apiKey);
              }
            },
      ]),
    ) as T;
  return guard({
    ...adapter,
    stream: (input) => adapter.stream({ ...input, onError: (error) => input.onError(withoutKey(error, apiKey)) }),
    ...(adapter.batchV2 ? { batchV2: guard(adapter.batchV2) } : {}),
  });
}
