/**
 * The JSON Schema of an answer in the form Anthropic takes (cinatra-ai/cinatra#5112).
 *
 * The Messages API refuses some JSON Schema validation keywords inside
 * `output_config.format.schema` with a 400 (cinatra-ai/cinatra#2339). The host hands over
 * the plain schema of its caller; this module leaves those keywords out and says each one
 * in the `description` of its subschema, so the model still reads it. The caller checks
 * the answer against its own schema. Where dropping a limit could reject an answer
 * the caller allows, we also relax the surrounding rule and describe it here.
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
  "items",
  "additionalProperties",
] as const;

/** Keywords whose value is an array of subschemas. */
const SCHEMA_ARRAY_KEYWORDS = ["items", "additionalProperties", "allOf", "anyOf", "oneOf", "prefixItems"] as const;

/**
 * Keywords whose value is a `{ name: subschema }` map. In the older `dependencies` a value
 * may also be a list of names, which passes through.
 */
const SCHEMA_MAP_KEYWORDS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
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

// Stop before expanding a shared or circular rule into a huge description.
function describeRule(prefix: string, rule: unknown): string {
  let remaining = 500;
  let json = "";
  const write = (value: unknown): void => {
    if (--remaining < 0 || json.length > 1000) throw new RangeError();
    if (Array.isArray(value)) {
      json += "[";
      for (let i = 0; i < value.length; i++) {
        if (i) json += ",";
        write(value[i]);
      }
      json += "]";
    } else if (isPlainObject(value)) {
      json += "{";
      let first = true;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (!first) json += ",";
        first = false;
        write(key);
        json += ":";
        write(value[key]);
      }
      json += "}";
    } else {
      if (typeof value === "string" && value.length > 1000) throw new RangeError();
      const literal = JSON.stringify(value);
      if (literal === undefined) throw new TypeError();
      json += literal;
    }
  };
  try {
    write(rule);
    if (json.length <= 1000) return prefix + json;
  } catch {
    // The caller still has the full rule.
  }
  return "the caller's schema has one more rule here that is too long to repeat";
}

function withRestatedConstraints(node: Record<string, unknown>, dropped: string[]): void {
  if (!dropped.length) return;
  const sentence = `Constraints (not enforced by the response format — you must satisfy them): ${dropped.join("; ")}.`;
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
  active: WeakMap<object, () => Record<string, unknown>>;
  /**
   * Result per input node. This is what makes a SHARED subschema
   * work: a schema may legitimately reuse one object for several properties
   * (`const SCORE = {...}; properties: { a: SCORE, b: SCORE }`), and treating
   * the second sighting as a cycle would leave it unchanged — the provider
   * would still 400. Memoizing (rather than skipping) changes every
   * occurrence and keeps the shared identity in the output.
   *
   * `cutAt` is set when the visit stopped somewhere below the node: the depth at
   * which the node was visited. Such a result is incomplete, so it never serves a
   * shallower place. It serves an equal or deeper one, where a new visit would reach
   * no further; without that, shared parts would double the visits at each level.
   */
  memo: WeakMap<object, { result: unknown; hasRef: boolean; cutAt: number | null }>;
  /** How often the visit stopped early so far: at the depth ceiling or at a cycle. */
  cuts: number;
  // Count references below each child, including those reached through a shared schema.
  refs: number;
  pointers?: Set<string>;
};

/**
 * Recursive worker. Returns the ORIGINAL reference when the subtree needed no
 * change, so an untouched schema is `===` its input all the way up.
 */
function acceptedNode(node: unknown, depth: number, state: Traversal): unknown {
  // Boolean schemas (`true` / `false`) and every non-schema leaf pass through.
  if (!isPlainObject(node)) return node;
  const known = state.memo.get(node);
  if (known && (known.cutAt === null || depth >= known.cutAt)) {
    // What holds an incomplete result is incomplete too.
    if (known.cutAt !== null) state.cuts += 1;
    if (known.hasRef) state.refs++;
    return known.result;
  }
  const ancestor = state.active.get(node);
  if (depth > MAX_DEPTH || ancestor) {
    state.cuts += 1;
    // A cut may hide a reference. Close cycles on the copy only once we
    // know the document needs changes, so a second pass sees no old limits.
    if (!state.pointers) return node;
    state.refs++;
    return ancestor ? ancestor() : node;
  }
  const cutsBefore = state.cuts;
  const refsBefore = state.refs;
  if (state.pointers) {
    for (const key of ["$ref", "$dynamicRef", "$recursiveRef"]) {
      const ref = node[key];
      if (typeof ref !== "string") continue;
      state.refs++;
      if (ref.startsWith("#/")) state.pointers.add(ref);
    }
  }
  const dropped: string[] = [];
  let next: Record<string, unknown> | null = null;
  const mutable = (): Record<string, unknown> => (next ??= { ...node });

  state.active.set(node, mutable);
  for (const keyword of UNSUPPORTED_KEYWORDS) {
    if (Object.prototype.hasOwnProperty.call(node, keyword)) {
      dropped.push(describeDroppedConstraint(keyword, node[keyword]));
      delete mutable()[keyword];
    }
  }

  // `format` is value-gated, not keyword-gated: supported values stay.
  if (typeof node.format === "string" && !SUPPORTED_STRING_FORMATS.includes(node.format)) {
    dropped.push(describeDroppedConstraint("format", node.format));
    delete mutable().format;
  }

  const loosened = new Set<string>();
  const visit = (keyword: string, child: unknown) => {
    const before = state.refs;
    const accepted = acceptedNode(child, depth + 1, state);
    if (accepted !== child || state.refs !== before) loosened.add(keyword);
    return accepted;
  };

  for (const keyword of SINGLE_SCHEMA_KEYWORDS) {
    const child = node[keyword];
    if (!isPlainObject(child)) continue;
    const accepted = visit(keyword, child);
    if (accepted !== child) mutable()[keyword] = accepted;
  }

  // Older drafts also allow a tuple of schemas in items.
  for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
    const child = node[keyword];
    if (!Array.isArray(child)) continue;
    const accepted = child.map((entry) => visit(keyword, entry));
    if (accepted.some((entry, i) => entry !== child[i])) mutable()[keyword] = accepted;
  }

  for (const keyword of SCHEMA_MAP_KEYWORDS) {
    const child = node[keyword];
    if (!isPlainObject(child)) continue;
    // `fromEntries` keeps a name such as `__proto__`, which an assignment would lose.
    const accepted = Object.fromEntries(
      Object.entries(child).map(([name, value]) => [name, acceptedNode(value, depth + 1, state)]),
    );
    if (Object.keys(child).some((name) => accepted[name] !== child[name])) mutable()[keyword] = accepted;
  }

  // More matches can violate a negation, overlap alternatives, switch the
  // conditional branch or exceed a count. Keep successful branches for
  // unevaluatedProperties and unevaluatedItems.
  const append = (part: unknown) => {
    const target = mutable();
    target.allOf = [...(Array.isArray(target.allOf) ? target.allOf : []), part];
  };
  if (loosened.has("not")) {
    delete mutable().not;
    dropped.push(describeRule("must not match ", node.not));
  }
  if (loosened.has("oneOf")) {
    const target = mutable();
    if ("anyOf" in target) append({ anyOf: target.oneOf });
    else target.anyOf = target.oneOf;
    delete target.oneOf;
    dropped.push(describeRule("must match exactly one of ", node.oneOf));
  }
  if (loosened.has("if")) {
    const target = mutable();
    const yes = "then" in target ? { allOf: [target.if, target.then] } : target.if;
    append({ anyOf: [yes, target.else ?? {}] });
    const rule: Record<string, unknown> = {};
    for (const key of ["if", "then", "else"]) {
      if (key in node) rule[key] = node[key];
      delete target[key];
    }
    dropped.push(describeRule("follow ", rule));
  }
  if (loosened.has("contains") && "maxContains" in node) {
    delete mutable().maxContains;
    const unit = node.maxContains === 1 ? "item" : "items";
    dropped.push(describeRule(`at most ${node.maxContains} ${unit} matching `, node.contains));
  }

  state.active.delete(node);
  const result = next === null ? node : next;
  if (next !== null) withRestatedConstraints(next, dropped);
  state.memo.set(node, { result, hasRef: state.refs !== refsBefore, cutAt: state.cuts === cutsBefore ? null : depth });
  return result;
}

function hasPointer(schema: unknown, pointer: string): boolean {
  for (const token of decodeURIComponent(pointer.slice(2)).split("/")) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!schema || typeof schema !== "object" || !Object.hasOwn(schema, key)) return false;
    schema = (schema as Record<string, unknown>)[key];
  }
  return true;
}

/**
 * The schema to send for a caller's `outputSchema`: the same object when nothing has to
 * change, else a changed copy. Never throws: an agent author writes this schema, and one
 * that cannot be read is handed on as it is, so the error of the call says what is wrong.
 */
export function acceptedOutputSchema(outputSchema: Record<string, unknown>): Record<string, unknown> {
  try {
    const visit = (pointers?: Set<string>) =>
      acceptedNode(outputSchema, 0, {
        active: new WeakMap(), memo: new WeakMap(), cuts: 0, refs: 0, pointers,
      }) as Record<string, unknown>;
    // A reference can point to a rule changed elsewhere in the document.
    if (visit() === outputSchema) return outputSchema;
    const pointers = new Set<string>();
    const changed = visit(pointers);
    // A pointer into a removed or moved branch would leave the schema invalid.
    for (const pointer of pointers) {
      if (!hasPointer(changed, pointer) && hasPointer(outputSchema, pointer)) return outputSchema;
    }
    return changed;
  } catch (err) {
    console.warn(
      "[anthropic] the output schema could not be read and stays unchanged:",
      err instanceof Error ? err.message : err,
    );
    return outputSchema;
  }
}
