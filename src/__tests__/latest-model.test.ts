// The default model is the newest one of the Opus line in the provider's own list,
// unless a person chose one (cinatra-ai/cinatra#6978). The connector's own
// `register(ctx)` and the real SDK client run against made-up lists and answers:
// `globalThis.fetch` is stubbed, so no request leaves the test.

import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import pkg from "../../package.json" with { type: "json" };
import { DECLARED_DEFAULT_CLAUDE_MODEL, newestOpusModel, type ListedClaudeModel } from "../model-rules";
import { withoutKey } from "../without-key";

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
/** What the provider lists, or its whole answer. */
let listed: ListedClaudeModel[] | "unreadable" | (() => Response);
/** A list read waits for this, so a test can act while the read is under way. */
let listGate: Promise<void>;
/** The key of each list read. */
let listReads: Array<string | null>;
let requests: Array<Record<string, unknown>>;
/** How the provider answers a message call. */
let answer: (body: Record<string, unknown>, path: string) => Response;
let createAdapter: () => Promise<LlmProviderAdapter | null>;
let surface: { getDefaultModel(): string; models: readonly string[] };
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
        if (capability === "llm-provider-surface") surface = provider.impl as typeof surface;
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
      if (typeof list === "function") return list();
      if (list === "unreadable") return json({ error: { message: "made-up-key has no list" } }, 503);
      return json({ data: list, has_more: false });
    }
    // Refuses a key that cannot be sent, as the real one does.
    new Headers(init?.headers);
    requests.push(JSON.parse(String(init?.body ?? "{}")));
    return answer(requests[requests.length - 1], new URL(String(input)).pathname);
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

  it("comes from one read also when somebody else needs the list meanwhile", async () => {
    const { listModels } = await import("../latest-model");
    const { opened, open } = gate();
    listGate = opened;
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    // A newer model is listed from now on: a read of its own would find it.
    listed = NEWER;
    const list = listModels("made-up-key");
    settings.defaultModel = "claude-opus-4-7";
    const names = (await createAdapter())!.listModels!();
    delete settings.defaultModel;
    await new Promise((resolve) => setTimeout(resolve, 0));
    open();
    expect(await model).toBe("claude-opus-5-6");
    expect((await list).map(({ id }) => id)).toEqual(LISTED.map(({ id }) => id));
    expect(await names).toEqual([...LISTED.map(({ id }) => id)].sort());
    expect(listReads).toHaveLength(1);
    // The next read is a new one, and it counts for the calls too.
    await listModels("made-up-key");
    expect(await defaultModel()).toBe("claude-opus-9-1");
    expect(listReads).toHaveLength(2);
  });

  it("is not read again that day after somebody else's failed read", async () => {
    const { listModels } = await import("../latest-model");
    listed = "unreadable";
    await expect(listModels("made-up-key")).rejects.toMatchObject({
      name: "ModelListError",
      status: 503,
      message: "Anthropic refused to list its models (HTTP 503). Check the API key.",
    });
    await defaultModel();
    expect(listReads).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no JSON", () => new Response('{"data": [{"id"', { headers: { "content-type": "application/json" } })],
    ["another page", () => new Response("hello")],
    ["no list", () => json({ object: "list" })],
    ["a list without a model", () => json({ data: [], has_more: false })],
    ["entries without an id", () => json({ data: [...LISTED, {}], has_more: false })],
  ])("does not come from an answer with %s, which is an error and no empty list", async (_case, list) => {
    const { listModels } = await import("../latest-model");
    listed = NEWER;
    await defaultModel();
    listed = list;
    await expect(listModels("made-up-key")).rejects.toThrow(/^Anthropic's model list could not be read/);
    expect(await defaultModel()).toBe("claude-opus-9-1");
  });

  it("is not asked for without a key", async () => {
    apiKey = undefined;
    expect(await createAdapter()).toBeNull();
    expect(listReads).toEqual([]);
  });
});

describe("a chosen model", () => {
  it("stays, and the list is not read", async () => {
    settings.defaultModel = "claude-sonnet-4-6";
    expect(await defaultModel()).toBe("claude-sonnet-4-6");
    expect(listReads).toEqual([]);
  });

  it("is what the setup page saves, as before", async () => {
    expect(await uiAction("saveConnection", { defaultModel: "claude-opus-4-7" })).toEqual({ banner: "saved" });
    expect(await defaultModel()).toBe("claude-opus-4-7");
    // The page submits its declared default when it could not load the saved values.
    await uiAction("saveConnection", { defaultModel: "claude-sonnet-4-6" });
    expect(await defaultModel()).toBe("claude-opus-4-7");
  });
});

it("the host's own page offers the declared default, which is the manifest's and stays allowed", () => {
  expect(surface.getDefaultModel()).toBe(DECLARED_DEFAULT_CLAUDE_MODEL);
  expect(surface.models).toContain(DECLARED_DEFAULT_CLAUDE_MODEL);
  settings.defaultModel = "claude-opus-4-7";
  expect(surface.getDefaultModel()).toBe("claude-opus-4-7");
  const { models } = pkg.cinatra.llmProvider;
  expect(models.default).toBe(DECLARED_DEFAULT_CLAUDE_MODEL);
  expect(models.allowed).toContain(DECLARED_DEFAULT_CLAUDE_MODEL);
});

describe("the probe of provider-side skills", () => {
  const probe = async (timeoutMs?: number) =>
    (await import("../native-skills-probe")).probeNativeSkills({ skillId: "skill_1", version: "1", timeoutMs });

  it("uses the latest model", async () => {
    listed = NEWER;
    expect(await probe()).toMatchObject({ accepted: true });
    expect(requests[0].model).toBe("claude-opus-9-1");
  });

  it("ends at its own time limit also while the list is read, and the read goes on", async () => {
    const { opened, open } = gate();
    listGate = opened;
    listed = NEWER;
    await expect(probe(10)).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toEqual([]);
    open();
    expect(await defaultModel()).toBe("claude-opus-9-1");
    expect(listReads).toHaveLength(1);
  });

  it("does not show the key", async () => {
    answer = () => json({ error: { message: "made-up-key is refused" } }, 401);
    const { reason } = await probe();
    expect(reason).toContain("[API key]");
    expect(reason).not.toContain("made-up-key");
    settings.defaultModel = "claude-opus-4-7";
    apiKey = "made-up-key\nsecond line";
    const error = await probe().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error)).not.toMatch(/made-up-key|second line/);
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
  const look = { name: "look", description: "d", parameters: { type: "object" }, execute: async () => ({}) };
  const native: Array<[string, unknown]> = [
    ["tool servers", { type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.com" }],
    ["provider-side skills", { type: "container_skills", skills: [{ skillId: "skill_1", version: "1", catalogSkillId: "c/s" }] }],
  ];

  describe.each(native)("of a plain call with %s", (kind, tool) => {
    const ask = async (over: Record<string, unknown> = {}) =>
      (await createAdapter())!.generate({ system: "s", prompt: "u", tools: [tool, look] as never, maxSteps: 2, ...over });

    it("is asked for together with the tools, and is the last text block", async () => {
      answer = answerWith(message([text("I look first."), text('{"a":1}')]));
      expect(await ask({ outputSchema })).toMatchObject({ text: '{"a":1}', status: "completed" });
      expect(requests).toHaveLength(1);
      expect(requests[0].output_config).toEqual({ effort: "medium", format: { type: "json_schema", schema: outputSchema } });
      expect(requests[0].tools).toContainEqual(expect.objectContaining({ name: "look" }));
      expect(requests[0]).toHaveProperty(kind === "tool servers" ? "mcp_servers.0" : "container.skills.0");
    });

    it("is never the text of an earlier step", async () => {
      answer = (body) =>
        answerWith(requests.length === 1 ? message([text("I look first."), toolUse], "tool_use") : message([], "refusal"))(body);
      expect(await ask({ outputSchema })).toMatchObject({ text: null, status: "incomplete", incompleteReason: "refusal" });
      expect(requests.map((body) => (body.output_config as { format?: unknown }).format)).toEqual(
        Array(2).fill({ type: "json_schema", schema: outputSchema }),
      );
    });

    it("has no text when it does not fit the schema", async () => {
      answer = answerWith(message([text("{}")], "schema_enforcement_failed"));
      expect(await ask({ outputSchema })).toMatchObject({
        text: null,
        status: "incomplete",
        incompleteReason: "schema_enforcement_failed",
      });
    });

    it("is not asked for without a schema, and all blocks are one text", async () => {
      answer = answerWith(message([text("one "), text("two")]));
      expect((await ask()).text).toBe("one two");
      expect(requests[0].output_config).toEqual({ effort: "medium" });
    });
  });

  describe.each<[string, unknown[]]>([
    ["no native tool", []],
    ...native.map(([kind, tool]): [string, unknown[]] => [kind, [tool]]),
  ])("of a plain call with %s", (_kind, tools) => {
    const ask = async (over: Record<string, unknown> = {}) =>
      (await createAdapter())!.generate({
        system: "s", prompt: "u", tools: [...tools, look] as never, maxSteps: 2, outputSchema, ...over,
      });

    it.each([
      ["a tool call", message([text("I look first."), toolUse], "tool_use")],
      ["a paused turn", message([text("I search first.")], "pause_turn")],
    ])("has no text and is unfinished when the last step ends with %s", async (_case, last) => {
      answer = answerWith(last);
      for (const maxSteps of [1, 2]) {
        requests = [];
        expect(await ask({ maxSteps })).toMatchObject({ text: null, status: "incomplete", incompleteReason: last.stop_reason });
        expect(requests).toHaveLength(maxSteps);
      }
    });

    it("has no text when the last text block holds none", async () => {
      answer = answerWith(message([text("I look first."), { type: "text" }]));
      expect((await ask()).text).toBeNull();
    });

    it("without a format ends with a tool call as before", async () => {
      answer = answerWith(message([text("I look first."), toolUse], "tool_use"));
      expect(await ask({ outputSchema: undefined })).toMatchObject({ text: "I look first.", status: "completed" });
    });
  });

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

  describe("of batch work", () => {
    const requestOf = (customId: string, over: Record<string, unknown> = {}) =>
      ({ customId, messages: [{ role: "user", content: "u" }], ...over }) as never;

    it("is asked for under the very id of the caller, whatever its form", async () => {
      answer = () => json({ id: "b", processing_status: "in_progress" });
      const ids = ["order", "json-order_1", "i".repeat(64)];
      await (await createAdapter())!.batchV2!.submit({ requests: ids.map((id) => requestOf(id, { outputSchema })) });
      expect(requests[0].requests).toEqual(
        ids.map((custom_id) => ({
          custom_id,
          params: expect.objectContaining({ output_config: { effort: "medium", format: { type: "json_schema", schema: outputSchema } } }),
        })),
      );
      // Such a request has no tools, so its answer is one text.
      expect((requests[0].requests as Array<{ params: object }>)[0].params).not.toHaveProperty("tools");
    });

    it("is refused before anything is sent when two requests have the same id", async () => {
      const submitted = (await createAdapter())!.batchV2!.submit({
        requests: [requestOf("order", { outputSchema }), requestOf("other"), requestOf("order")],
      });
      await expect(submitted).rejects.toThrow('Two batch requests have the same id "order".');
      expect(requests).toEqual([]);
    });

    it("is read from the row alone, and a row with odd content does not end the download", async () => {
      const contents: Array<[string, unknown, string?]> = [
        ["json", [text('{"a":1}')]],
        ["unfit", [text("{}")], "schema_enforcement_failed"],
        ["text", [text("one "), text("two")]],
        ["no-list", "odd"],
        ["nothing", null],
        ["null-block", [null, text("rest")]],
      ];
      answer = (_body, path) =>
        path.endsWith("/results")
          ? new Response(
              contents
                .map(([custom_id, content, stop = "end_turn"]) =>
                  JSON.stringify({ custom_id, result: { type: "succeeded", message: { ...message([], stop), content } } }),
                )
                .join("\n"),
            )
          : json({
              id: "b",
              processing_status: "ended",
              results_url: "https://api.anthropic.com/v1/messages/batches/b/results",
            });
      const rows = await (await createAdapter())!.batchV2!.download("b");
      expect(rows.map((row) => [row.customId, row.status === "succeeded" && row.text])).toEqual([
        ["json", '{"a":1}'],
        ["unfit", null],
        ["text", "one two"],
        ["no-list", null],
        ["nothing", null],
        ["null-block", "rest"],
      ]);
      expect(rows[1]).toMatchObject({ stopReason: "schema_enforcement_failed" });
    });
  });
});

it("a model the provider no longer offers is an error with status 404, also with native MCP and only once", async () => {
  answer = () => json({ type: "error", error: { type: "not_found_error", message: "model: gone" } }, 404);
  const adapter = (await createAdapter())!;
  const tools = [{ type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.com" }] as never;
  await expect(adapter.generate({ system: "s", prompt: "u" })).rejects.toMatchObject({ status: 404 });
  // With the feature required and without: the ordinary second road is not tried either.
  await expect(
    adapter.generate({ system: "s", prompt: "u", tools, capabilityRequired: "native_mcp" } as never),
  ).rejects.toMatchObject({ status: 404 });
  await expect(adapter.generate({ system: "s", prompt: "u", tools })).rejects.toMatchObject({ status: 404 });
  expect(requests).toHaveLength(3);
});

it.each([
  ["that quotes the key", "made-up-key"],
  ["about a key that cannot be sent", "made-up-key\nsecond line"],
])("an error %s does not show it, and neither does the server's log", async (_case, key) => {
  apiKey = key;
  settings.defaultModel = "claude-opus-4-7";
  answer = () => json({ error: { message: "made-up-key is refused" } }, 400);
  const adapter = (await createAdapter())!;
  const tools = [{ type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.com" }] as never;
  const heard = listeners();
  const errors = [
    await adapter.generate({ system: "s", prompt: "u" }).catch((e) => e),
    await adapter.generate({ system: "s", prompt: "u", tools }).catch((e) => e),
    await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "f" }).catch((e) => e),
    await adapter.stream({ system: "s", messages: [], ...heard }).then(() => heard.onError.mock.calls[0][0]),
    await adapter.batchV2!.submit({ requests: [] } as never).catch((e) => e),
    await adapter.batchV2!.retrieve("b").catch((e) => e),
    await adapter.batchV2!.download("b").catch((e) => e),
    await adapter.batchV2!.cancel!("b").catch((e) => e),
  ];
  expect(errors.every((e) => e instanceof Error)).toBe(true);
  const shown = inspect([errors, vi.mocked(console.warn).mock.calls], { depth: 9, showHidden: true });
  expect(shown).toContain("[API key]");
  expect(shown).not.toMatch(/made-up-key|second line/);
});

it("withoutKey cleans an error in place, its stack and its cause included, and copies the rest", () => {
  const cause = new Error("about made-up-key");
  const error = Object.assign(new TypeError("made-up-key"), { status: 401, cause, error: { message: "made-up-key" } });
  // The runtime writes the message into the stack at the first look.
  expect(`${error.stack}${cause.stack}`).toContain("made-up-key");
  expect(withoutKey(error, "made-up-key")).toBe(error);
  expect(error).toMatchObject({ status: 401, message: "[API key]", error: { message: "[API key]" } });
  expect(`${error.stack}${cause.message}${cause.stack}`).not.toContain("made-up-key");
  const body = { a: ["made-up-key", 1, null] };
  expect(withoutKey(body, "made-up-key")).toEqual({ a: ["[API key]", 1, null] });
  expect(body.a[0]).toBe("made-up-key");
  expect(withoutKey("text", undefined)).toBe("text");
  // The runtime's own error of an aborted call has a read-only message.
  const aborted = new AbortController();
  aborted.abort();
  expect(withoutKey(aborted.signal.reason, "made-up-key")).toMatchObject({ name: "AbortError" });
  expect(withoutKey(new DOMException("made-up-key"), "made-up-key").message).toBe("[API key]");
});
