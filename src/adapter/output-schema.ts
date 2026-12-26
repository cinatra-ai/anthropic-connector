/** The `format` values the API takes on a string. */
const SUPPORTED_STRING_FORMATS: readonly string[] = [
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
];

/** The validation keywords the API refuses. */
const UNSUPPORTED_KEYWORDS: readonly string[] = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
];

function describeDroppedConstraint(keyword: string, value: unknown): string {
  switch (keyword) {
    case "minimum":
      return `minimum ${String(value)} (inclusive)`;
    case "maximum":
      return `maximum ${String(value)} (inclusive)`;
    case "exclusiveMinimum":
      return `greater than ${String(value)}`;
    case "exclusiveMaximum":
      return `less than ${String(value)}`;
    case "multipleOf":
      return `a multiple of ${String(value)}`;
    case "maxItems":
      return `at most ${String(value)} items`;
    case "uniqueItems":
      return value === true ? "all items unique" : `uniqueItems ${String(value)}`;
    case "minProperties":
      return `at least ${String(value)} properties`;
    case "maxProperties":
      return `at most ${String(value)} properties`;
    case "format":
      return `format "${String(value)}"`;
    default:
      return `${keyword} ${String(value)}`;
  }
}

function withRestatedConstraints(node: Record<string, unknown>, dropped: string[]): void {
  if (!dropped.length) return;
  const sentence = `Constraints (not enforced by the response format — you must satisfy them): ${dropped.join("; ")}.`;
  const existing = typeof node.description === "string" ? node.description.trim() : "";
  node.description = existing.length > 0 ? `${existing} ${sentence}` : sentence;
}

type Schema = Record<string, unknown>;

// Unevaluated keywords depend on which parts matched. Removing one can make them stricter.
const STOP = [
  "$id", "$anchor", "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor",
  "unevaluatedProperties", "unevaluatedItems",
];

const PLACES = [
  ["walk", "map", "properties", "patternProperties", "$defs", "definitions"],
  ["walk", "single", "additionalProperties"],
  ["walk", "items", "items"],
  ["walk", "list", "prefixItems", "anyOf", "allOf"],
  ["group", "single", "not"],
  ["group", "single", "if", "then", "else"],
  ["group", "single", "contains", "minContains", "maxContains"],
  ["group", "map", "dependentSchemas"],
  ["group", "map", "dependencies"],
  ["group", "single", "propertyNames"],
  ["group", "single", "additionalItems"],
  ["group", "single", "contentSchema"],
  ["alternatives", "list", "oneOf"],
] as const;

const unchanged = Symbol();

function errorName(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.name === "string") return error.name;
  } catch {
    // The thrown object may itself be unreadable.
  }
  return "Error";
}

function isObject(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// No answer allowed by the caller may be refused by the copy.
// Inspect everything first. Only rewrite if the whole document is safe to change.
export function acceptedOutputSchema(schema: Schema): Schema {
  function pass(write: boolean) {
    let visits = 0;
    let limits = 0;
    let refs = 0;

    function visit(value: unknown, depth: number, inGroup: boolean): unknown {
      if (!isObject(value) && typeof value !== "boolean") return value;
      if (depth > 64 || ++visits > 10_000) throw unchanged;
      if (typeof value === "boolean") return value;
      if (STOP.some(key => Object.hasOwn(value, key))) throw unchanged;
      if (Object.hasOwn(value, "$ref")) {
        const ref = value.$ref;
        if (inGroup || typeof ref !== "string" ||
            !/^#\/(?:\$defs|definitions)\/[^/]+$/.test(ref) || /%2f/i.test(ref)) throw unchanged;
        refs++;
      }

      const copy = write && !inGroup ? { ...value } : undefined;
      const dropped: string[] = [];
      const refused = UNSUPPORTED_KEYWORDS.filter(key => Object.hasOwn(value, key));
      if (typeof value.format === "string" && !SUPPORTED_STRING_FORMATS.includes(value.format)) refused.push("format");
      limits += refused.length;
      if (copy) {
        for (const key of refused) {
          dropped.push(describeDroppedConstraint(key, value[key]));
          delete copy[key];
        }
      }

      for (const [mode, shape, ...keys] of PLACES) {
        const before = limits;
        const refsBefore = refs;
        const child = (part: unknown) => visit(part, depth + 1, inGroup || mode === "group");
        for (const key of keys) {
          if (!Object.hasOwn(value, key)) continue;
          const part = value[key];
          const target = mode === "group" ? undefined : copy;
          if (shape === "map" && isObject(part)) {
            const entries = Object.entries(part);
            if (target) target[key] = Object.fromEntries(entries.map(([name, sub]) => [name, child(sub)]));
            else entries.forEach(([, sub]) => child(sub));
          } else if ((shape === "list" || shape === "items") && Array.isArray(part)) {
            if (target) target[key] = part.map(child);
            else part.forEach(child);
          } else if (shape === "single" || shape === "items") {
            const result = child(part);
            if (target) target[key] = result;
          }
        }
        if (!copy) continue;
        if (mode === "group" && limits !== before) {
          const present = keys.filter(key => Object.hasOwn(value, key));
          const rule = Object.fromEntries(present.map(key => [key, value[key]]));
          dropped.push("follow " + JSON.stringify(rule));
          for (const key of present) delete copy[key];
        }
        if (mode === "alternatives" && (limits !== before || refs !== refsBefore)) {
          if (Object.hasOwn(copy, "anyOf")) {
            copy.allOf = [...(Array.isArray(copy.allOf) ? copy.allOf : []), { anyOf: copy.oneOf }];
          } else copy.anyOf = copy.oneOf;
          delete copy.oneOf;
          dropped.push("exactly one of the alternatives must match");
        }
      }
      if (copy) withRestatedConstraints(copy, dropped);
      return copy ?? value;
    }

    const result = visit(schema, 0, false) as Schema;
    return { result, limits };
  }

  try {
    return pass(false).limits ? pass(true).result : schema;
  } catch (error) {
    if (error !== unchanged) {
      console.warn(
        "[anthropic] the output schema could not be read and stays unchanged:",
        errorName(error),
      );
    }
    return schema;
  }
}
