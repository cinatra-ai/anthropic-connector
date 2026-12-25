// The connector brings the plain output schema of its caller into the form the
// provider takes (cinatra-ai/cinatra#5112). Every case goes through the batch request
// the connector builds; `latest-model.test.ts` covers the other calls.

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
  it.each([
    ...["not", "if", "then", "else", "contains", "propertyNames", "additionalItems"],
    ...["unevaluatedItems", "unevaluatedProperties", "contentSchema", "items", "additionalProperties"],
  ])("reaches the schema in %s", (keyword) => {
    expect(sent({ [keyword]: limited })).toEqual({ [keyword]: said });
  });
  it.each(["allOf", "anyOf", "oneOf", "prefixItems", "items"])("reaches each schema in the list %s", (keyword) => {
    expect(sent({ [keyword]: [{ type: "null" }, limited] })).toEqual({ [keyword]: [{ type: "null" }, said] });
  });
  it.each(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"])(
    "reaches each named schema in %s",
    (keyword) => {
      // A name that is also a keyword is a name here.
      expect(sent({ [keyword]: { minimum: limited, other: true } })).toEqual({
        [keyword]: { minimum: said, other: true },
      });
    },
  );

  it.each(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"])(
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

  /** The schema inside this many schemas. */
  const nested = (schema: Schema, levels: number): Schema => {
    let outer = schema;
    for (let i = 0; i < levels; i += 1) outer = { not: outer };
    return outer;
  };

  // The visitor stops at a depth of 64. The deep place comes first, the shallow one after it.
  it.each([61, 62, 63, 64, 65])("changes a shared schema whole after it was cut off under %i others", (levels) => {
    const shared = { not: { properties: { v: limited } } };
    const { allOf } = sent({ allOf: [nested(shared, levels), shared] }) as { allOf: Schema[] };
    expect(allOf[1]).toEqual({ not: { properties: { v: said } } });
  });

  it("changes a schema whole after it was cut off in a circle", () => {
    const outer: Schema = { minimum: 1 };
    const inner: Schema = { not: outer };
    outer.not = inner;
    const { allOf } = sent({ allOf: [outer, inner] }) as { allOf: Schema[] };
    expect(allOf[1].not).toMatchObject({ description: told("minimum 1 (inclusive)") });
  });

  it("visits a deep schema with shared parts only a few times", () => {
    let visits = 0;
    let schema: Schema = { minimum: 1 };
    for (let i = 0; i < 80; i += 1) {
      const inner = schema;
      schema = {
        get not() {
          visits += 1;
          if (visits > 100_000) throw new Error("too many visits");
          return inner;
        },
        if: inner,
      };
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sent(schema);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is the same when the schema already has it", () => {
    const once = sent(object({ confidence: RANGE }));
    expect(once).toEqual(object({ confidence: RANGE_SENT }));
    expect(sent(once)).toBe(once);
  });

  it("hands on a schema it cannot read as it is, and says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const schema = {
      get properties(): never {
        throw new Error("boom");
      },
    };
    expect(sent(schema)).toBe(schema);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("ends on a schema that holds itself", () => {
    const schema: Schema = { minimum: 1 };
    schema.properties = { self: schema };
    expect(sent(schema)).toMatchObject({ description: told("minimum 1 (inclusive)") });
  });
});
