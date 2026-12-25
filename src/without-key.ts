// The key never leaves this connector in a text of the provider or of the runtime: a refusal
// can quote it, and so does the runtime's error about a key that cannot be sent as a
// request header (cinatra-ai/cinatra#6978).

const MARK = "[API key]";

/**
 * The value with the key replaced in every string of it. An error is changed in place,
 * so it stays the same error with its class, status and code; the rest is copied.
 */
export function withoutKey<T>(value: T, apiKey: string | undefined): T {
  if (!apiKey) return value;
  const seen = new Set<unknown>();
  const clean = (part: unknown): unknown => {
    if (typeof part === "string") return part.split(apiKey).join(MARK);
    if (part === null || typeof part !== "object" || seen.has(part)) return part;
    if (part instanceof Error) {
      seen.add(part);
      const error = part as Error & Record<string, unknown>;
      for (const name of ["message", "stack", "cause", "error"]) {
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
