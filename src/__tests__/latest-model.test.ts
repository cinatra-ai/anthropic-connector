// The default model is the newest one of the Opus line in the provider's own list,
// unless a person chose one (cinatra-ai/cinatra#6978). The connector's own
// `register(ctx)` and the real SDK client run against made-up lists and answers:
// `globalThis.fetch` is stubbed, so no request leaves the test.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { DECLARED_DEFAULT_CLAUDE_MODEL, newestOpusModel, type ListedClaudeModel } from "../model-rules";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A list entry as the provider sends it. */
const entry = (id: string, over: Partial<ListedClaudeModel> = {}): ListedClaudeModel => ({
  id,
  display_name: `Name of ${id}`,
  line: id.split("-")[1],
  lifecycle: "active",
  ...over,
});
const LISTED = [
  entry("claude-fable-5-1", { line: null }),
  entry("claude-sonnet-5-6"),
  entry("claude-opus-5-6"),
  entry("claude-opus-5-5"),
  entry("claude-haiku-4-5-20251001"),
  entry("claude-opus-4-5-20251101"),
];
const NEWER = [entry("claude-opus-9-1"), ...LISTED];

type Settings = { defaultModel?: string; mcpMode?: string };

let apiKey: string | undefined;
let settings: Settings;
let listed: ListedClaudeModel[] | "unreadable";
/** A list read waits for this, so a test can act while the read is under way. */
let listGate: Promise<void>;
/** The key of each list read. */
let listReads: Array<string | null>;
let requests: Array<Record<string, unknown>>;
/** How the provider answers a message call. */
let answer: (body: Record<string, unknown>) => Response;
let createAdapter: () => Promise<LlmProviderAdapter | null>;
let uiAction: (id: string, input?: unknown) => Promise<unknown>;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const text = (value: string) => ({ type: "text", text: value });
const toolUse = { type: "tool_use", id: "tu_1", name: "look", input: {} };
const message = (content: unknown[], stop_reason = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "m",
  content,
  stop_reason,
  usage: { input_tokens: 3, output_tokens: 5 },
});

/** The same message as a stream. */
function stream({ content, stop_reason, ...rest }: ReturnType<typeof message>) {
  const events: Array<Record<string, unknown>> = [
    { type: "message_start", message: { ...rest, content: [], stop_reason: null } },
    ...(content as Array<Record<string, unknown>>).flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block.type === "text" ? { ...block, text: "" } : block },
      {
        type: "content_block_delta",
        index,
        delta:
          block.type === "text"
            ? { type: "text_delta", text: block.text }
            : { type: "input_json_delta", partial_json: "{}" },
      },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

/** Answers every call with this message, streamed when the call asks for that. */
const answerWith = (reply: ReturnType<typeof message>) => (body: Record<string, unknown>) =>
  body.stream ? stream(reply) : json(reply);

function listeners() {
  return {
    onStepStart: vi.fn(),
    onStepEnd: vi.fn(),
    onTextDelta: vi.fn(),
    onToolCall: vi.fn(),
    onToolResult: vi.fn(),
    onUsageData: vi.fn(),
    onError: vi.fn(),
  };
}

/** A promise and the function that fulfils it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const defaultModel = async () => (await createAdapter())!.defaultModel;

/** Load the connector as a newly started process does: nothing read yet. */
async function startProcess() {
  vi.resetModules();
  const { register } = await import("../register");
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:anthropic-connection": { readRowFromDatabase: () => (apiKey ? { apiKey } : null) },
    "@cinatra-ai/host:connector-config": {
      read: (_key: string, fallback: unknown) => ({ ...(fallback as object), ...settings }),
      write: (_key: string, value: Settings) => {
        settings = JSON.parse(JSON.stringify(value));
      },
      delete: () => {
        settings = {};
      },
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "nango-system": {
      isNangoConfigured: () => false,
      getPrimarySavedNangoConnection: () => null,
      providerConfigKeys: {},
      connectionIds: {},
    },
  };
  register({
    capabilities: {
      registerProvider: (capability: string, provider: { impl: Record<string, unknown> }) => {
        if (capability === "llm-provider-adapter") {
          createAdapter = provider.impl.createAdapter as typeof createAdapter;
        }
      },
      resolveProviders: (capability: string) =>
        services[capability] ? [{ packageName: "host", impl: services[capability] }] : [],
    },
    ui: {
      registerSetupSurface: () => {},
      registerSettingsSurface: () => {},
      registerAction: (action: { id: string; handler: (input: unknown) => Promise<unknown> }) => {
        actions[action.id] = action.handler;
      },
    },
  } as never);
  uiAction = (id, input = {}) => actions[id](input);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  apiKey = "made-up-key";
  settings = { mcpMode: "native" };
  listed = LISTED;
  listGate = Promise.resolve();
  listReads = [];
  requests = [];
  answer = answerWith(message([text("ok")]));
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname === "/v1/models") {
      const list = listed;
      listReads.push(new Headers(init?.headers).get("x-api-key"));
      await new Promise<void>((resolve, reject) => {
        void listGate.then(resolve);
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
      if (list === "unreadable") return json({ error: { message: "made-up-key has no list" } }, 503);
      return json({ data: list, has_more: false });
    }
    requests.push(JSON.parse(String(init?.body)));
    return answer(requests[requests.length - 1]);
  });
  await startProcess();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the rule for the latest model", () => {
  it("takes the newest model of the line and compares versions as numbers", () => {
    expect(newestOpusModel(LISTED)).toBe("claude-opus-5-6");
    expect(newestOpusModel([entry("claude-opus-5-9"), entry("claude-opus-5-10")])).toBe("claude-opus-5-10");
    expect(newestOpusModel([entry("claude-opus-5-10"), entry("claude-opus-6")])).toBe("claude-opus-6");
  });

  it("follows the id when the list states no line", () => {
    expect(newestOpusModel([{ id: "claude-opus-9" }, { id: "claude-sonnet-10" }])).toBe("claude-opus-9");
  });

  it.each([
    entry("claude-opus-9-preview"),
    entry("claude-opus-9-20270901"),
    entry("claude-opus-9-1-20270901"),
    entry("claude-opus-9-fast"),
    entry("claude-opus-latest"),
    entry("claude-sonnet-9"),
    entry("claude-sonnet-9", { line: "opus" }),
    entry("claude-opus-9", { line: null }),
    entry("claude-opus-9", { lifecycle: "deprecated" }),
    entry("claude-opus-9", { lifecycle: "retired" }),
  ])("never takes $id (line $line, $lifecycle)", (model) => {
    expect(newestOpusModel([model])).toBeNull();
    expect(newestOpusModel([model, ...LISTED])).toBe("claude-opus-5-6");
  });
});

describe("the default model of a connection without a chosen model", () => {
  it("is a newer model a day after the provider lists it, and the call is sent to it", async () => {
    expect(await defaultModel()).toBe("claude-opus-5-6");
    listed = NEWER;
    vi.advanceTimersByTime(DAY_MS);
    const adapter = (await createAdapter())!;
    expect(adapter.defaultModel).toBe("claude-opus-9-1");
    await adapter.generate({ system: "s", prompt: "u" });
    // A caller that passes an empty model gets the default as well.
    await adapter.generate({ system: "s", prompt: "u", model: "" });
    expect(requests.map((body) => body.model)).toEqual(["claude-opus-9-1", "claude-opus-9-1"]);
  });

  it("comes from one read a day", async () => {
    await defaultModel();
    vi.advanceTimersByTime(DAY_MS - 1);
    await defaultModel();
    expect(listReads).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await defaultModel();
    expect(listReads).toHaveLength(2);
  });

  it("comes from one read for calls that arrive while it is under way", async () => {
    listed = NEWER;
    let open!: () => void;
    listGate = new Promise<void>((resolve) => (open = resolve));
    const both = Promise.all([defaultModel(), defaultModel()]);
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    open();
    expect(await both).toEqual(["claude-opus-9-1", "claude-opus-9-1"]);
    expect(listReads).toHaveLength(1);
  });

  it.each([
    ["cannot be read", "unreadable" as const],
    ["names no model of the line", [entry("claude-next-1")]],
  ])("stays the last known one when the list %s, with one warning and no read for a day", async (_case, bad) => {
    listed = NEWER;
    await defaultModel();
    listed = bad;
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("claude-opus-9-1");
    expect(await defaultModel()).toBe("claude-opus-9-1");
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(listReads).toHaveLength(2);
  });

  it("is the declared one after a restart without a readable list, until the next read", async () => {
    listed = NEWER;
    await defaultModel();
    listed = "unreadable";
    await startProcess();
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_CLAUDE_MODEL);
    listed = NEWER;
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("claude-opus-9-1");
  });

  it("does not wait for the list longer than five seconds", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    listGate = new Promise(() => {});
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    limit.abort(new DOMException("too late", "TimeoutError"));
    expect(await model).toBe(DECLARED_DEFAULT_CLAUDE_MODEL);
    expect(timeout.mock.calls).toEqual([[5_000]]);
  });

  it("leaves the key out of the log line about a failed read", async () => {
    listed = "unreadable";
    await defaultModel();
    apiKey = "made-up-key\nsecond line";
    await defaultModel();
    const lines = vi.mocked(console.warn).mock.calls.map((line) => line.join(" "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("HTTP 503");
    expect(lines.join()).not.toContain("made-up-key");
  });

  it("belongs to the key: another one reads its own list", async () => {
    listed = NEWER;
    await defaultModel();
    listed = LISTED;
    apiKey = "other-made-up-key";
    expect(await defaultModel()).toBe("claude-opus-5-6");
    expect(listReads).toEqual(["made-up-key", "other-made-up-key"]);
  });

  it("is found by the read of the select too, which is the only one", async () => {
    listed = "unreadable";
    await defaultModel();
    listed = NEWER;
    const { options } = (await uiAction("listModels")) as { options: Array<{ label: string }> };
    expect(options[0].label).toContain("claude-opus-9-1");
    expect(await defaultModel()).toBe("claude-opus-9-1");
    expect(listReads).toHaveLength(2);
    await startProcess();
    await uiAction("listModels");
    await defaultModel();
    expect(listReads).toHaveLength(3);
  });

  it("is not asked for without a key", async () => {
    apiKey = undefined;
    expect(await createAdapter()).toBeNull();
    expect(await uiAction("listModels")).toEqual({ options: [] });
    expect(listReads).toEqual([]);
  });
});

describe("a chosen model", () => {
  it("stays, and the list is not read", async () => {
    settings.defaultModel = "claude-sonnet-4-6";
    expect(await defaultModel()).toBe("claude-sonnet-4-6");
    expect(listReads).toEqual([]);
  });

  it("ends when a person saves Latest, which the select offers first with its model", async () => {
    settings.defaultModel = "claude-sonnet-4-6";
    expect(await uiAction("currentConfig")).toEqual({ defaultModel: "claude-sonnet-4-6" });
    const { options } = (await uiAction("listModels")) as { options: Array<{ value: string; label: string }> };
    expect(options[0]).toEqual({ value: "latest", label: "Latest (Name of claude-opus-5-6)" });
    expect(options).toContainEqual({ value: "claude-sonnet-5-6", label: "Name of claude-sonnet-5-6" });
    // The saved choice stays selectable although the key no longer lists it.
    expect(options).toContainEqual({ value: "claude-sonnet-4-6", label: "claude-sonnet-4-6" });
    expect(await uiAction("saveConnection", { defaultModel: "latest" })).toEqual({ banner: "saved" });
    expect(settings).toEqual({ mcpMode: "native" });
    expect(await uiAction("currentConfig")).toEqual({ defaultModel: "latest" });
    expect(await defaultModel()).toBe("claude-opus-5-6");
  });

  it("is what a person selects from the key's list, and nothing else", async () => {
    await uiAction("saveConnection", { defaultModel: "claude-sonnet-5-6" });
    expect(settings.defaultModel).toBe("claude-sonnet-5-6");
    expect(await uiAction("saveConnection", { defaultModel: "claude-made-up-1" })).toEqual({
      banner: "error",
      message: expect.stringContaining("does not list"),
    });
    expect(settings.defaultModel).toBe("claude-sonnet-5-6");
  });

  it("is kept by a save that does not change it, without a list", async () => {
    settings.defaultModel = "claude-sonnet-4-6";
    listed = "unreadable";
    expect(await uiAction("saveConnection", { defaultModel: "claude-sonnet-4-6" })).toEqual({ banner: "saved" });
    expect(await uiAction("saveConnection", {})).toEqual({ banner: "saved" });
    expect(settings.defaultModel).toBe("claude-sonnet-4-6");
    expect(listReads).toEqual([]);
  });

  it("is not made when the key is replaced while its list is read", async () => {
    const { opened, open } = gate();
    listGate = opened;
    const saved = uiAction("saveConnection", { defaultModel: "claude-sonnet-5-6" });
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    apiKey = "other-made-up-key";
    open();
    expect(await saved).toEqual({ banner: "error", message: expect.stringContaining("replaced meanwhile") });
    expect(settings).not.toHaveProperty("defaultModel");
  });

  it("is not changed, and the save says so, when the list cannot be read", async () => {
    listed = "unreadable";
    expect(await uiAction("saveConnection", { defaultModel: "claude-sonnet-5-6" })).toEqual({
      banner: "error",
      message: expect.stringContaining("could not be read"),
    });
    expect(settings).not.toHaveProperty("defaultModel");
  });
});

describe("effort and output limit of a call", () => {
  const send = async (over: Record<string, unknown>) => {
    await (await createAdapter())!.generate({ system: "s", prompt: "u", ...over });
    return requests[requests.length - 1];
  };

  it.each([
    ["claude-opus-5-6", undefined, "medium"],
    ["claude-opus-5-6", "low", "low"],
    ["claude-sonnet-5-6", "high", "high"],
    ["claude-opus-4-5-20251101", undefined, "medium"],
    ["claude-sonnet-4-6", undefined, "medium"],
    ["claude-sonnet-4-5-20250929", "high", undefined],
    ["claude-haiku-4-5-20251001", undefined, undefined],
    ["something-else", "low", undefined],
  ])("%s with effort %s asked is sent %s", async (model, reasoningEffort, sent) => {
    expect((await send({ model, reasoningEffort })).output_config).toEqual(sent && { effort: sent });
  });

  it.each([
    ["claude-opus-5-6", 80, 16_080, undefined],
    ["claude-opus-5-6", undefined, 20_096, undefined],
    ["claude-opus-5-6", 5_333, 21_333, undefined],
    // The SDK refuses a larger limit without streaming.
    ["claude-opus-5-6", 5_334, 21_334, true],
    ["claude-opus-5-6", 120_000, 128_000, true],
    // No more than the model gives, whatever the caller names.
    ["claude-opus-5-6", 200_000, 128_000, true],
    ["claude-sonnet-4-6", 80, 80, undefined],
    ["something-else", undefined, 4096, undefined],
  ])("%s with an answer limit of %s is sent %s, streamed: %s", async (model, maxTokens, limit, streamed) => {
    const body = await send({ model, maxTokens });
    expect([body.max_tokens, body.stream]).toEqual([limit, streamed]);
  });

  it("a streamed whole answer reads like any other", async () => {
    const result = await (await createAdapter())!.generate({ system: "s", prompt: "u", maxTokens: 50_000 });
    expect(result).toMatchObject({ text: "ok", status: "completed", usage: { outputTokens: 5 } });
  });

  it("are the same for native MCP, a stream and a file input", async () => {
    const adapter = (await createAdapter())!;
    const tools = [{ type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.com" }] as never;
    await adapter.generate({ system: "s", prompt: "u", maxTokens: 80, tools });
    await adapter.stream({ system: "s", messages: [], maxTokens: 80, ...listeners() });
    await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "file_1", maxTokens: 80 });
    expect(requests).toHaveLength(3);
    expect(requests[0].mcp_servers).toMatchObject([{ name: "m", url: "https://mcp.example.com" }]);
    for (const body of requests) {
      expect(body).toMatchObject({
        model: "claude-opus-5-6",
        max_tokens: 16_080,
        output_config: { effort: "medium" },
      });
    }
  });

  it("stand beside the answer format", async () => {
    const outputSchema = { type: "object", properties: {}, additionalProperties: false };
    expect((await send({ outputSchema })).output_config).toEqual({
      effort: "medium",
      format: { type: "json_schema", schema: outputSchema },
    });
  });
});

describe("an answer that did not end by itself", () => {
  const execute = vi.fn(async () => ({}));
  const tools = [{ name: "look", description: "d", parameters: { type: "object" }, execute }] as never;
  beforeEach(() => execute.mockClear());

  it.each(["max_tokens", "refusal", "model_context_window_exceeded", "a_later_reason"])(
    "is reported by a plain call and by a file input: %s",
    async (reason) => {
      answer = answerWith(message([text("half")], reason));
      const adapter = (await createAdapter())!;
      const expected = { text: "half", status: "incomplete", incompleteReason: reason };
      expect(await adapter.generate({ system: "s", prompt: "u" })).toMatchObject(expected);
      expect(
        await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "file_1" }),
      ).toMatchObject(expected);
    },
  );

  it("runs no tool in a plain call", async () => {
    answer = answerWith(message([toolUse], "max_tokens"));
    const result = await (await createAdapter())!.generate({ system: "s", prompt: "u", tools, maxSteps: 3 });
    expect(result).toMatchObject({ text: null, status: "incomplete" });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["in its text", text("half")],
    ["in a tool call", toolUse],
  ])("ends a stream with an error and runs no tool, %s", async (_case, block) => {
    answer = answerWith(message([block], "max_tokens"));
    const heard = listeners();
    await (await createAdapter())!.stream({ system: "s", messages: [], tools, ...heard });
    expect(heard.onError).toHaveBeenCalledTimes(1);
    expect(heard.onError.mock.calls[0][0].message).toContain("max_tokens");
    expect(heard.onUsageData).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 5 }));
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  describe("because its turn was paused", () => {
    const paused = message([text("half")], "pause_turn");
    /** What the next step adds to the conversation. */
    const said = { role: "assistant", content: paused.content };
    const native = [{ type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.com" }] as never;
    /** Pauses the first turn and ends the second. */
    const resumed = (body: Record<string, unknown>) =>
      answerWith(requests.length === 1 ? paused : message([text("whole")]))(body);

    it.each([
      ["plain", undefined],
      ["with native MCP", native],
    ])("goes on in the next step, and is unfinished without one: %s", async (_case, given) => {
      const adapter = (await createAdapter())!;
      answer = resumed;
      expect(await adapter.generate({ system: "s", prompt: "u", tools: given, maxSteps: 2 })).toMatchObject({
        text: "whole",
        status: "completed",
      });
      expect(requests).toHaveLength(2);
      expect(requests[1].messages).toEqual([...(requests[0].messages as unknown[]), said]);
      answer = answerWith(paused);
      expect(await adapter.generate({ system: "s", prompt: "u", tools: given })).toMatchObject({
        text: "half",
        status: "incomplete",
        incompleteReason: "pause_turn",
      });
    });

    it.each([
      ["plain", undefined],
      ["with native MCP", native],
    ])("goes on in a stream, and is an error after its last step: %s", async (_case, given) => {
      const adapter = (await createAdapter())!;
      answer = resumed;
      const heard = listeners();
      await adapter.stream({ system: "s", messages: [], tools: given, ...heard });
      expect(heard.onTextDelta.mock.calls).toEqual([["half"], ["whole"]]);
      expect(heard.onError).not.toHaveBeenCalled();
      expect(requests).toHaveLength(2);
      expect(requests[1].messages).toEqual([...(requests[0].messages as unknown[]), said]);
      answer = answerWith(paused);
      await adapter.stream({ system: "s", messages: [], tools: given, maxSteps: 2, ...heard });
      expect(heard.onError).toHaveBeenCalledTimes(1);
      expect(heard.onError.mock.calls[0][0].message).toContain("pause_turn");
      expect(requests).toHaveLength(4);
    });
  });

  it("is not what a complete answer is taken for", async () => {
    const heard = listeners();
    const adapter = (await createAdapter())!;
    await adapter.stream({ system: "s", messages: [], ...heard });
    expect(heard.onError).not.toHaveBeenCalled();
    expect(await adapter.generate({ system: "s", prompt: "u" })).toMatchObject({
      status: "completed",
      incompleteReason: null,
    });
  });
});

describe("an answer in a JSON format", () => {
  const outputSchema = { type: "object" };

  it("is the last text block", async () => {
    answer = answerWith(message([text('{"a":'), text('{"a":1}')]));
    const adapter = (await createAdapter())!;
    expect((await adapter.generate({ system: "s", prompt: "u", outputSchema })).text).toBe('{"a":1}');
    expect(
      (await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "f", outputSchema })).text,
    ).toBe('{"a":1}');
    // Without a format the blocks are one text.
    expect((await adapter.generate({ system: "s", prompt: "u" })).text).toBe('{"a":{"a":1}');
  });

  it("is never the text of an earlier step", async () => {
    const tools = [{ name: "look", description: "d", parameters: { type: "object" }, execute: async () => ({}) }];
    answer = (body) =>
      answerWith(requests.length === 1 ? message([text("I look first."), toolUse], "tool_use") : message([], "refusal"))(body);
    const result = await (await createAdapter())!.generate({
      system: "s",
      prompt: "u",
      outputSchema,
      tools: tools as never,
      maxSteps: 2,
    });
    expect(result).toMatchObject({ text: null, status: "incomplete", incompleteReason: "refusal" });
    expect(requests).toHaveLength(2);
  });

  it("has no text when it does not fit the schema", async () => {
    answer = answerWith(message([text("{}")], "schema_enforcement_failed"));
    expect(await (await createAdapter())!.generate({ system: "s", prompt: "u", outputSchema })).toMatchObject({
      text: null,
      status: "incomplete",
      incompleteReason: "schema_enforcement_failed",
    });
  });
});

it("a model the provider no longer offers is an error with status 404, also with native MCP and only once", async () => {
  answer = () => json({ type: "error", error: { type: "not_found_error", message: "model: gone" } }, 404);
  const adapter = (await createAdapter())!;
  const tools = [{ type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.com" }] as never;
  await expect(adapter.generate({ system: "s", prompt: "u" })).rejects.toMatchObject({ status: 404 });
  await expect(
    adapter.generate({ system: "s", prompt: "u", tools, capabilityRequired: "native_mcp" } as never),
  ).rejects.toMatchObject({ status: 404 });
  expect(requests).toHaveLength(2);
});
