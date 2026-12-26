import { afterEach, describe, expect, it, vi } from "vitest";
import { toAnthropicBatchRequest } from "../adapter/anthropic-batch-v2";

type Schema = Record<string, unknown>;

/** The schema in the request the connector builds for this one. */
function sent(outputSchema: unknown): unknown {
  const { params } = toAnthropicBatchRequest(
    { customId: "row", messages: [{ role: "user", content: "u" }], outputSchema: outputSchema as Schema },
    "claude-sonnet-4-6",
  );
  return (params as unknown as { output_config: { format: { schema: unknown } } }).output_config.format.schema;
}

const told = (constraints: string) =>
  `Constraints (not enforced by the response format — you must satisfy them): ${constraints}.`;
const object = (properties: Schema, over: Schema = {}): Schema => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
  ...over,
});

const RANGE = { type: "number", minimum: 0, maximum: 1 };
const RANGE_SENT = { type: "number", description: told("minimum 0 (inclusive); maximum 1 (inclusive)") };
const ITEMS_TEXT = "Each email of the card, with used true when a call claimed it.";
const usedItem = object(
  { artifactId: { type: "string" }, used: { type: "boolean" }, usedAt: { type: "string" } },
  { required: ["artifactId", "used"] },
);

afterEach(() => vi.restoreAllMocks());

describe("a schema that callers use today", () => {
  // Left: what the host and the agents declare. Right: what the host made of it for this
  // provider while the rules stood there.
  it.each<[string, Schema, Schema]>([
    [
      "the object classifier",
      object({
        objectTypeId: { type: "string" },
        confidence: RANGE,
        isNewType: { type: "boolean" },
        inferredCategory: { anyOf: [{ type: "string", enum: ["profile", "content"] }, { type: "null" }] },
        canonicalKeys: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
      }),
      object({
        objectTypeId: { type: "string" },
        confidence: RANGE_SENT,
        isNewType: { type: "boolean" },
        inferredCategory: { anyOf: [{ type: "string", enum: ["profile", "content"] }, { type: "null" }] },
        canonicalKeys: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
      }),
    ],
    [
      "the artifact matcher",
      object({ verdicts: { type: "array", items: object({ extension: { type: "string" }, confidence: RANGE }) } }),
      object({ verdicts: { type: "array", items: object({ extension: { type: "string" }, confidence: RANGE_SENT }) } }),
    ],
    [
      "the skill matcher",
      object({ matched: { type: "boolean" }, score: RANGE, rationale: { type: "string", maxLength: 500 } }),
      object({ matched: { type: "boolean" }, score: RANGE_SENT, rationale: { type: "string", maxLength: 500 } }),
    ],
    [
      "the sent emails of the email delivery agent",
      object({ items: { type: "array", description: ITEMS_TEXT, maxItems: 50, items: usedItem } }),
      object({ items: { type: "array", description: `${ITEMS_TEXT} ${told("at most 50 items")}`, items: usedItem } }),
    ],
  ])("%s", (_name, declared, received) => {
    const before = structuredClone(declared);
    expect(sent(declared)).toEqual(received);
    // The caller checks the answer against its own schema, so that one stays whole.
    expect(declared).toEqual(before);
  });

  it.each<[string, Schema]>([
    [
      "the personal skill",
      object({ name: { type: "string" }, description: { type: "string" }, content: { type: "string" } }),
    ],
    ["the chat classifier", object({ durable: { type: "boolean" }, instruction: { type: ["string", "null"] } })],
    ["the draft of the email drafting agent", object({ draftBundleRef: { type: "string", format: "uuid" } })],
  ])("%s goes out as it is", (_name, declared) => {
    expect(sent(declared)).toBe(declared);
  });
});

describe("the form the provider takes", () => {
  it.each([
    ["minimum", 2, "minimum 2 (inclusive)"],
    ["maximum", 2, "maximum 2 (inclusive)"],
    ["exclusiveMinimum", 2, "greater than 2"],
    ["exclusiveMaximum", 2, "less than 2"],
    ["multipleOf", 2, "a multiple of 2"],
    ["maxItems", 2, "at most 2 items"],
    ["uniqueItems", true, "all items unique"],
    ["uniqueItems", false, "uniqueItems false"],
    ["minProperties", 2, "at least 2 properties"],
    ["maxProperties", 2, "at most 2 properties"],
    ["format", "phone", 'format "phone"'],
  ])("says %s %s in the description instead", (keyword, value, words) => {
    expect(sent({ properties: { v: { [keyword]: value } } })).toEqual({
      properties: { v: { description: told(words) } },
    });
  });

  it.each(["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"])(
    "keeps the format %s",
    (format) => {
      const schema = { properties: { v: { type: "string", format } } };
      expect(sent(schema)).toBe(schema);
    },
  );

  it("keeps what the provider takes", () => {
    const schema = object({
      text: { type: "string", minLength: 1, maxLength: 5, pattern: "^a+$" },
      list: { type: "array", minItems: 1, items: { type: "string" } },
    });
    expect(sent(schema)).toBe(schema);
  });

  const limited = { type: "number", minimum: 1 };
  const said = { type: "number", description: told("minimum 1 (inclusive)") };
  it.each(["items", "additionalProperties"])("reaches the schema in %s", (keyword) => {
    expect(sent({ [keyword]: limited })).toEqual({ [keyword]: said });
  });
  it.each(["allOf", "anyOf", "prefixItems", "items"])("reaches each schema in the list %s", (keyword) => {
    expect(sent({ [keyword]: [{ type: "null" }, limited] })).toEqual({ [keyword]: [{ type: "null" }, said] });
  });
  it.each(["properties", "patternProperties", "$defs", "definitions"])(
    "reaches each named schema in %s",
    (keyword) => {
      // A name that is also a keyword is a name here.
      expect(sent({ [keyword]: { minimum: limited, other: true } })).toEqual({
        [keyword]: { minimum: said, other: true },
      });
    },
  );

  it.each(["properties", "patternProperties", "$defs", "definitions"])(
    "keeps every name in %s, also one that JavaScript treats specially",
    (keyword) => {
      const named = (limitedOne: Schema) =>
        `{"${keyword}":{"__proto__":{"type":"string"},"constructor":true,"v":${JSON.stringify(limitedOne)}}}`;
      expect(JSON.stringify(sent(JSON.parse(named(limited))))).toBe(named(said));
    },
  );

  it("leaves values alone that only look like a schema", () => {
    const schema = object({
      v: { enum: [{ minimum: 3 }], const: { maximum: 4 }, default: { minimum: 5 }, examples: [{ uniqueItems: true }] },
    });
    expect(sent(schema)).toBe(schema);
  });

  it("changes a schema that several properties share in every place", () => {
    const shared = { ...RANGE };
    expect(sent({ properties: { a: shared, b: shared, c: { items: shared } } })).toEqual({
      properties: { a: RANGE_SENT, b: RANGE_SENT, c: { items: RANGE_SENT } },
    });
    expect(shared).toEqual(RANGE);
  });

  it("is the same when the schema already has it", () => {
    const once = sent(object({ confidence: RANGE }));
    expect(once).toEqual(object({ confidence: RANGE_SENT }));
    expect(sent(once)).toBe(once);
  });

  it("hands on a schema it cannot read as it is, and says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const schema = {
      minimum: 1,
      get properties(): never {
        throw new Error("boom");
      },
    };
    expect(sent(schema)).toBe(schema);
    expect(warn.mock.calls).toEqual([["[anthropic] the output schema could not be read and stays unchanged:", "Error"]]);
  });

  it("discards the copy if describing a whole group fails", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const literal = { get secret(): never { throw new TypeError("private schema text"); } };
    const schema = { properties: { a: RANGE }, not: { minimum: 1, const: literal } };
    expect(sent(schema)).toBe(schema);
    expect(warn.mock.calls).toEqual([["[anthropic] the output schema could not be read and stays unchanged:", "TypeError"]]);
  });

  it("distinguishes names and literal values from schema keywords", () => {
    const literal = { $id: "x", $ref: "#", minimum: 3 };
    const data = { enum: [literal], const: literal, examples: [literal], default: literal, extension: literal };
    expect(sent({ ...data, properties: { $id: RANGE } })).toEqual({ ...data, properties: { $id: RANGE_SENT } });
  });
});

const ref = { $ref: "#/$defs/x" };
const groups: [string, (part: Rule) => Schema][] = [
  ["not", part => ({ not: part })],
  ["if", part => ({ if: part, then: false, else: true })],
  ["then", part => ({ if: true, then: part, else: false })],
  ["else", part => ({ if: false, then: true, else: part })],
  ["contains", part => ({ contains: part, minContains: 0, maxContains: 1 })],
  ["dependentSchemas", part => ({ dependentSchemas: { a: part } })],
  ["dependencies", part => ({ dependencies: { a: part, b: ["a"] } })],
  ["propertyNames", part => ({ propertyNames: part })],
  ["additionalItems", part => ({ additionalItems: part })],
  ["contentSchema", part => ({ contentSchema: part })],
];

describe("whole groups", () => {
  it.each(groups)("drops %s only with a refused limit", (_, group) => {
    const rule = group({ allOf: [{ format: "phone" }] });
    const schema = { minimum: 1, ...rule };
    const before = structuredClone(schema);
    expect(sent(schema)).toEqual({ description: told(`minimum 1 (inclusive); follow ${JSON.stringify(rule)}`) });
    expect(schema).toEqual(before);
    const clean = group({ format: "uuid" });
    expect(sent({ ...RANGE, ...clean })).toEqual({ ...RANGE_SENT, ...clean });
    for (const part of [ref, { anyOf: [ref, RANGE] }]) {
      const unsafe = { $defs: { x: RANGE }, ...group(part) };
      expect(sent(unsafe)).toBe(unsafe);
    }
  });
});

describe("oneOf", () => {
  const oneOf = [RANGE, true];
  const anyOf = [RANGE_SENT, true];
  const description = told("exactly one of the alternatives must match");
  it("relaxes overlapping alternatives and keeps unaffected ones", () => {
    expect(sent({ oneOf })).toEqual({ anyOf, description });
    expect(sent({ ...RANGE, oneOf: [true, false] })).toEqual({ ...RANGE_SENT, oneOf: [true, false] });
  });
  it("keeps an existing anyOf and appends to allOf", () => {
    for (const extra of [{}, { allOf: [RANGE] }]) {
      expect(sent({ oneOf, anyOf: [false], ...extra })).toEqual({
        anyOf: [false], allOf: [...(extra.allOf ? [RANGE_SENT] : []), { anyOf }], description,
      });
    }
  });
  it.each(["$defs", "definitions"])("allows a changed %s target to overlap", key => {
    const branches = [{ items: { $ref: `#/${key}/a~1b` } }, true];
    const clean = { [key]: { "a/b": true }, oneOf: branches };
    expect(sent(clean)).toBe(clean);
    expect(sent({ ...clean, [key]: { "a/b": RANGE } })).toEqual({
      [key]: { "a/b": RANGE_SENT }, anyOf: branches, description,
    });
  });
});

function nested(levels: number, schema: Schema): Schema {
  while (levels-- > 0) schema = { items: schema };
  return schema;
}

describe("the whole document stays unchanged", () => {
  it.each(["$id", "$anchor", "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor",
    "unevaluatedProperties", "unevaluatedItems"])("stops at %s even inside a group", key => {
    const schema = { minimum: 0, not: { properties: { a: { [key]: key.startsWith("unevaluated") ? false : "x" } } } };
    expect(sent(schema)).toBe(schema);
  });
  it.each(["#", "#x", "#/properties/x", "#/$defs", "#/definitions/x/not", "#/$defs/x%2Fnot", "other.json"])(
    "stops at %s", $ref => {
      const schema = { minimum: 0, allOf: [{ $ref }] };
      expect(sent(schema)).toBe(schema);
    },
  );
  it("works through level 64 and stops at 65 even for a boolean", () => {
    expect(sent(nested(64, RANGE))).toEqual(nested(64, RANGE_SENT));
    const schema = { minimum: 0, ...nested(64, { items: false }) };
    expect(sent(schema)).toBe(schema);
  });
  it("counts occurrences including shared and boolean schemas", () => {
    expect(sent({ minimum: 0, allOf: Array(9999).fill(true) })).not.toHaveProperty("minimum");
    const wide = { minimum: 0, allOf: Array(10000).fill(true) };
    expect(sent(wide)).toBe(wide);
    let shared: Schema = RANGE;
    for (let i = 0; i < 50; i++) shared = { anyOf: [shared, shared] };
    expect(sent(shared)).toBe(shared);
    const circle: Schema = { minimum: 0 };
    circle.items = circle;
    expect(sent(circle)).toBe(circle);
  });
  it.each([
    { $defs: { x: { minimum: 0 } }, ...nested(65, { not: ref }) },
    { items: { $id: "child", oneOf: [{ minimum: 0 }, false], allOf: [{ $ref: "#/oneOf/0" }] } },
    { not: { $anchor: "positive", type: "number", minimum: 1 }, allOf: [{ $ref: "#positive" }] },
  ])("preserves reference scope in regression %#", schema => {
    expect(sent(schema)).toBe(schema);
  });
});

// Draft 2020-12 subset used below. Local references always point to the leaf x.
// additionalItems and dependencies are obsolete, and contentSchema is an annotation.
type Rule = boolean | {
  type?: string;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  minProperties?: number;
  $defs?: { x: Rule };
  $ref?: string;
  $dynamicRef?: string;
  $recursiveRef?: string;
  format?: string;
  not?: Rule;
  oneOf?: Rule[];
  anyOf?: Rule[];
  allOf?: Rule[];
  if?: Rule;
  then?: Rule;
  else?: Rule;
  properties?: Record<string, Rule>;
  patternProperties?: Record<string, Rule>;
  additionalProperties?: Rule;
  dependentSchemas?: Record<string, Rule>;
  propertyNames?: Rule;
  unevaluatedProperties?: Rule;
  prefixItems?: Rule[];
  items?: Rule;
  contains?: Rule;
  minContains?: number;
  maxContains?: number;
  unevaluatedItems?: Rule;
};

type Marks = Set<string | number>;

// Failure returns null. Only successful schemas at this instance contribute marks.
function check(rule: Rule, value: unknown, x: Rule): Marks | null {
  const marks: Marks = new Set();
  if (typeof rule === "boolean") return rule ? marks : null;
  const test = (part: Rule) => check(part, value, x);
  const merge = (result: Marks | null) => {
    if (!result) return false;
    for (const key of result) marks.add(key);
    return true;
  };
  // A dynamic reference to a JSON pointer resolves like an ordinary reference.
  // The older $recursiveRef has no effect in 2020-12.
  if ((rule.$ref || rule.$dynamicRef) && !merge(test(x))) return null;
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (rule.type && (rule.type === "integer" ? !Number.isInteger(value) : rule.type !== kind)) return null;
  if (typeof value === "number" && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) return null;
  if (rule.not !== undefined && test(rule.not)) return null;
  if (rule.allOf && !rule.allOf.every((part) => merge(test(part)))) return null;
  for (const key of ["anyOf", "oneOf"] as const) {
    const parts = rule[key];
    if (!parts) continue;
    const hits = parts.filter((part) => merge(test(part))).length;
    if (!hits || (key === "oneOf" && hits !== 1)) return null;
  }
  if (rule.if !== undefined) {
    const branch = merge(test(rule.if)) ? rule.then : rule.else;
    if (branch !== undefined && !merge(test(branch))) return null;
  }

  if (Array.isArray(value)) {
    if (value.length > (rule.maxItems ?? Infinity)) return null;
    let hits = 0;
    for (const [i, item] of value.entries()) {
      const part = rule.prefixItems?.[i] ?? rule.items;
      if (part !== undefined) {
        if (!check(part, item, x)) return null;
        marks.add(i);
      }
      if (rule.contains !== undefined && check(rule.contains, item, x)) {
        hits++;
        marks.add(i);
      }
    }
    if (rule.contains !== undefined && (hits < (rule.minContains ?? 1) || hits > (rule.maxContains ?? Infinity))) return null;
    if (rule.unevaluatedItems !== undefined) {
      for (const [i, item] of value.entries()) {
        if (!marks.has(i) && !check(rule.unevaluatedItems, item, x)) return null;
        marks.add(i);
      }
    }
  } else if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length < (rule.minProperties ?? 0)) return null;
    for (const [name, item] of entries) {
      if (rule.propertyNames !== undefined && !check(rule.propertyNames, name, x)) return null;
      const dep = rule.dependentSchemas?.[name];
      if (dep !== undefined && !merge(test(dep))) return null;
      const parts: Rule[] = [];
      const property = rule.properties?.[name];
      if (property !== undefined) parts.push(property);
      for (const [pattern, part] of Object.entries(rule.patternProperties ?? {})) {
        if (new RegExp(pattern).test(name)) parts.push(part);
      }
      if (!parts.length && rule.additionalProperties !== undefined) parts.push(rule.additionalProperties);
      if (parts.some((part) => !check(part, item, x))) return null;
      if (parts.length) marks.add(name);
    }
    if (rule.unevaluatedProperties !== undefined) {
      for (const [name, item] of entries) {
        if (!marks.has(name) && !check(rule.unevaluatedProperties, item, x)) return null;
        marks.add(name);
      }
    }
  }
  return marks;
}

function valid(schema: Exclude<Rule, boolean>, value: unknown) {
  return check(schema, value, schema.$defs?.x ?? false) !== null;
}

describe("the small schema checker", () => {
  it("counts successful branches and items", () => {
    expect(valid({ oneOf: [true, true] }, 1)).toBe(false);
    expect(valid({ not: { minimum: 0 } }, -1)).toBe(true);
    expect(valid({ contains: { minimum: 0 }, maxContains: 1 }, [0, 1])).toBe(false);
    expect(valid({ contains: { minimum: 0 }, unevaluatedItems: false }, [-1, 1])).toBe(false);
    expect(valid({ $defs: { x: { maximum: 0 } }, $ref: "#/$defs/x" }, 1)).toBe(false);
  });

  it("collects every successful branch and discards failed ones", () => {
    const a = { properties: { a: { minimum: 0 } } };
    const b = { properties: { b: true } };
    const both = { anyOf: [a, b], unevaluatedProperties: false };
    expect(valid(both, { a: 1, b: 2 })).toBe(true);
    expect(valid(both, { a: -1, b: 2 })).toBe(false);
    const conditional = { allOf: [{ if: a, then: b }], unevaluatedProperties: false };
    expect(valid(conditional, { a: 1, b: 2 })).toBe(true);
    expect(valid(conditional, { a: -1, b: 2 })).toBe(false);
  });
});

it("keeps every valid answer across seeded nested schemas", () => {
  let seed = 5112;
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const leaves: Rule[] = [
    { type: "integer", maximum: 0 }, { minimum: 1 }, { maxItems: 1 }, { minProperties: 1 },
    { type: "number" }, { type: "string", format: "phone" }, { type: "object" }, true, false,
  ];
  const leaf = () => leaves[draw(leaves.length)];
  const generate = (depth: number): Rule => {
    if (!depth || !draw(4)) {
      if (draw(3)) return leaf();
      return [{ $ref: "#/$defs/x" }, { $dynamicRef: "#/$defs/x" }, { $recursiveRef: "#/$defs/x" }][draw(3)];
    }
    const part = () => generate(depth - 1);
    const choices = [
      () => ({ not: part() }), () => ({ oneOf: [part(), part()] }),
      () => ({ if: part(), then: part(), else: part() }),
      () => ({ contains: part(), maxContains: draw(2), minContains: 0 }),
      () => ({ allOf: [part(), part()] }), () => ({ anyOf: [part(), part()] }),
      () => ({ properties: { a: part() } }), () => ({ patternProperties: { "^b": part() } }),
      () => ({ additionalProperties: part() }), () => ({ dependentSchemas: { a: part() } }),
      () => ({ propertyNames: part() }), () => ({ unevaluatedProperties: part() }),
      () => ({ items: part() }), () => ({ prefixItems: [part()] }),
      () => ({ contains: part() }), () => ({ unevaluatedItems: part() }),
      () => ({
        additionalItems: part(), dependencies: { a: part() }, contentSchema: part(),
        definitions: { y: part() }, allOf: [part()],
      }),
    ];
    return choices[draw(choices.length)]();
  };
  const answers = [
    null, true, false, -2, -1, -0.5, 0, 0.5, 1, 2, "", "a", [], [-1], [1], [-1, 1], [0, 1], ["a", false],
    {}, { a: -1 }, { a: 1 }, { b: 0 }, { a: 1, b: 2 }, { a: [0] }, [{ a: 1 }],
  ];
  const cases: typeof groups = [
    ...groups,
    ["oneOf", part => ({ oneOf: [part, generate(2)] })],
    ["oneOf with reference", part => ({ oneOf: [ref, part] })],
  ];
  for (const [kind, group] of cases) {
    const key = kind.split(" ")[0];
    let changes = 0;
    let successes = 0;
    for (let i = 0; i < 400; i++) {
      const part = generate(3);
      const original = {
        ...group(i % 2 ? part : { allOf: [part, { minimum: 1 }] }),
        $defs: { x: kind === "oneOf with reference" ? { minimum: 0 } : leaf() },
        ...(draw(3) ? {} : { anyOf: [generate(2), generate(2)] }),
      };
      const before = structuredClone(original);
      const changed = sent(original) as Exclude<Rule, boolean>;
      expect(sent(changed)).toBe(changed);
      const rewritten = !(key in changed);
      if (rewritten) changes++;
      for (const answer of answers) {
        if (!valid(before, answer)) continue;
        if (rewritten) successes++;
        if (!valid(changed, answer)) throw new Error(JSON.stringify({ before, changed, answer }));
      }
    }
    expect(changes, kind).toBeGreaterThan(50);
    expect(successes, kind).toBeGreaterThan(100);
  }
});
