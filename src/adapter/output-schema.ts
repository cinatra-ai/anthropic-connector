/**
 * The JSON Schema of an answer in the form Anthropic takes (cinatra-ai/cinatra#5112).
 *
 * The Messages API refuses some JSON Schema validation keywords inside
 * `output_config.format.schema` with a 400 (cinatra-ai/cinatra#2339). The host hands over
 * the plain schema of its caller; this module leaves those keywords out and says each one
 * in the `description` of its subschema, so the model still reads it. The caller checks
 * the answer against its own schema.
 *
 * The sets below are what the API was SEEN to refuse, in a keyword matrix run against
 * `claude-sonnet-4-6` on 2026-08-03. The published list is broader: it names `minLength`
 * and `maxLength`, which the API takes.
 *
 *   REFUSED  — number/integer: minimum, maximum, exclusiveMinimum, exclusiveMaximum,
 *              multipleOf; array: maxItems, uniqueItems; object: minProperties,
 *              maxProperties; string: a `format` outside the list below
 *   TAKEN    — minLength, maxLength, pattern, minItems, description, title, default,
 *              examples, enum, const, anyOf, $defs/$ref, additionalProperties:false
 *
 * The API looks at every level, so the visitor does too. The matrix covers ONE model: when
 * another one refuses more, run it again and extend the set here.
 */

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

// ---------------------------------------------------------------------------
// Schema-aware traversal vocabulary
// ---------------------------------------------------------------------------
//
// A JSON Schema document mixes SCHEMA-valued keywords with INSTANCE-valued
// ones. Recursing blindly over every object would corrupt instance data: a
// schema `{ enum: [{ minimum: 3 }] }` describes a literal VALUE that happens to
// have a `minimum` key, and stripping it would change the accepted value set.
// So traversal is driven by these explicit keyword lists and NOTHING else —
// `enum`, `const`, `default` and `examples` are never entered.

/** Keywords whose value is a single subschema. */
const SINGLE_SCHEMA_KEYWORDS = [
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "additionalItems",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
] as const;

/** Keywords whose value is an array of subschemas. */
const SCHEMA_ARRAY_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;

/** Keywords whose value is a `{ name: subschema }` map. */
const SCHEMA_MAP_KEYWORDS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
] as const;

/**
 * Depth ceiling. Real schemas nest a handful of levels; a schema that nests
 * without end (agent authors write their own) must not blow the stack. Beyond
 * the ceiling the node is passed through untouched — degrade toward the
 * provider's own error, never toward a local crash.
 */
const MAX_DEPTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Human-readable restatement of a dropped constraint. Deterministic (stable
 * key order, stable wording) so the changed schema — and therefore the
 * provider-side prompt/grammar cache key — is stable across identical inputs.
 */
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

/**
 * Append-only description merge. The restatement is explicitly labelled as
 * unenforced so a reader (human or model) is never misled into believing the
 * response format itself guarantees the constraint.
 */
function withRestatedConstraints(
  node: Record<string, unknown>,
  dropped: { keyword: string; value: unknown }[],
): void {
  if (dropped.length === 0) return;
  const restated = dropped.map((d) => describeDroppedConstraint(d.keyword, d.value)).join("; ");
  const sentence = `Constraints (not enforced by the response format — you must satisfy them): ${restated}.`;
  const existing = typeof node.description === "string" ? node.description.trim() : "";
  node.description = existing.length > 0 ? `${existing} ${sentence}` : sentence;
}

/** Per-call traversal state. */
type Traversal = {
  /**
   * Nodes on the CURRENT recursion path — the cycle guard. A JSON schema
   * cannot legally be cyclic, but `outputSchema` is a plain in-process object
   * handed to us by callers, so a cycle is reachable via a programming error.
   */
  active: WeakSet<object>;
  /**
   * Result per input node. This is what makes a SHARED subschema
   * work: a schema may legitimately reuse one object for several properties
   * (`const SCORE = {...}; properties: { a: SCORE, b: SCORE }`), and treating
   * the second sighting as a cycle would leave it unchanged — the provider
   * would still 400. Memoizing (rather than skipping) changes every
   * occurrence and keeps the shared identity in the output.
   */
  memo: WeakMap<object, unknown>;
};

/**
 * Recursive worker. Returns the ORIGINAL reference when the subtree needed no
 * change, so an untouched schema is `===` its input all the way up.
 */
function acceptedNode(node: unknown, depth: number, state: Traversal): unknown {
  // Boolean schemas (`true` / `false`) and every non-schema leaf pass through.
  if (!isPlainObject(node)) return node;
  // A fully-processed node is reused verbatim (shared-subschema support).
  if (state.memo.has(node)) return state.memo.get(node);
  // Depth cutoff is deliberately NOT memoized: the truncated pass-through must
  // never be reused for the same node reached at a shallower depth.
  if (depth > MAX_DEPTH) return node;
  if (state.active.has(node)) return node;
  state.active.add(node);

  const dropped: { keyword: string; value: unknown }[] = [];
  let next: Record<string, unknown> | null = null;
  const mutable = (): Record<string, unknown> => (next ??= { ...node });

  for (const keyword of UNSUPPORTED_KEYWORDS) {
    if (Object.prototype.hasOwnProperty.call(node, keyword)) {
      dropped.push({ keyword, value: node[keyword] });
      delete mutable()[keyword];
    }
  }

  // `format` is value-gated, not keyword-gated: supported values stay.
  if (typeof node.format === "string" && !SUPPORTED_STRING_FORMATS.includes(node.format)) {
    dropped.push({ keyword: "format", value: node.format });
    delete mutable().format;
  }

  const replaceChild = (key: string, value: unknown) => {
    mutable()[key] = value;
  };

  for (const keyword of SINGLE_SCHEMA_KEYWORDS) {
    const child = node[keyword];
    if (!isPlainObject(child)) continue;
    const accepted = acceptedNode(child, depth + 1, state);
    if (accepted !== child) replaceChild(keyword, accepted);
  }

  // `items` is polymorphic: a single subschema (2020-12) or a tuple of
  // subschemas (draft-07 and earlier). `additionalProperties` is a subschema
  // when it is an object and a boolean otherwise (the `false` that every
  // structured-output surface requires).
  for (const keyword of ["items", "additionalProperties"] as const) {
    const child = node[keyword];
    if (isPlainObject(child)) {
      const accepted = acceptedNode(child, depth + 1, state);
      if (accepted !== child) replaceChild(keyword, accepted);
    } else if (Array.isArray(child)) {
      const accepted = child.map((entry) => acceptedNode(entry, depth + 1, state));
      if (accepted.some((entry, i) => entry !== child[i])) replaceChild(keyword, accepted);
    }
  }

  for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
    const child = node[keyword];
    if (!Array.isArray(child)) continue;
    const accepted = child.map((entry) => acceptedNode(entry, depth + 1, state));
    if (accepted.some((entry, i) => entry !== child[i])) replaceChild(keyword, accepted);
  }

  for (const keyword of SCHEMA_MAP_KEYWORDS) {
    const child = node[keyword];
    if (!isPlainObject(child)) continue;
    let changed = false;
    const acceptedMap: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(child)) {
      const accepted = acceptedNode(value, depth + 1, state);
      acceptedMap[name] = accepted;
      if (accepted !== value) changed = true;
    }
    if (changed) replaceChild(keyword, acceptedMap);
  }

  // Legacy `dependencies`: each value is EITHER a subschema (object) or a
  // required-property-name array. Only the schema form is traversed.
  const dependencies = node.dependencies;
  if (isPlainObject(dependencies)) {
    let changed = false;
    const acceptedDeps: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(dependencies)) {
      if (isPlainObject(value)) {
        const accepted = acceptedNode(value, depth + 1, state);
        acceptedDeps[name] = accepted;
        if (accepted !== value) changed = true;
      } else {
        acceptedDeps[name] = value;
      }
    }
    if (changed) replaceChild("dependencies", acceptedDeps);
  }

  state.active.delete(node);
  const result = next === null ? node : next;
  if (next !== null) withRestatedConstraints(next, dropped);
  state.memo.set(node, result);
  return result;
}

/**
 * The schema to send for a caller's `outputSchema`: the same object when nothing has to
 * change, else a changed copy. Never throws: an agent author writes this schema, and one
 * that cannot be read goes out as it is, so the provider's own error says what is wrong.
 */
export function acceptedOutputSchema(outputSchema: Record<string, unknown>): Record<string, unknown> {
  try {
    return acceptedNode(outputSchema, 0, { active: new WeakSet(), memo: new WeakMap() }) as Record<string, unknown>;
  } catch (err) {
    console.warn(
      "[anthropic] the output schema could not be read and is sent unchanged:",
      err instanceof Error ? err.message : err,
    );
    return outputSchema;
  }
}
