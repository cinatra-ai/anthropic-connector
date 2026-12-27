import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmTool } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

const betaCreateMock = vi.fn();
const messagesCreateMock = vi.fn();
const betaStreamMock = vi.fn();
const gaStreamMock = vi.fn();
const writeLogMock = vi.fn(async (_input: unknown) => {});

vi.mock("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    beta = { messages: { create: betaCreateMock, stream: betaStreamMock } };
    messages = { create: messagesCreateMock, stream: gaStreamMock };
    constructor(_config: unknown) {}
  }
  return { default: MockAnthropic };
});

vi.mock("../telemetry", () => ({
  writeAnthropicLogFile: (input: unknown) => writeLogMock(input),
}));

import { createAnthropicProviderAdapter } from "../adapter/anthropic-adapter";

beforeEach(() => {
  betaStreamMock.mockReset();
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const first = { id: "mcptoolu_a", name: "read_glimmer", serverLabel: "glimmer-lab" };
const second = { id: "mcptoolu_b", name: "count_sparks", serverLabel: "spark-loft" };

function use(tool = first, chunks: string[] = [], input = {}, type = "mcp_tool_use") {
  return {
    start: {
      type, id: tool.id, name: tool.name, input,
      ...(type === "mcp_tool_use" ? { server_name: tool.serverLabel } : {}),
    },
    deltas: chunks.map((partial_json) => ({ type: "input_json_delta", partial_json })),
  };
}

function result(tool: typeof first, content: unknown, is_error = false) {
  return { start: { type: "mcp_tool_result", tool_use_id: tool.id, content, is_error } };
}

function text(value: string) {
  return { start: { type: "text", text: "" }, deltas: [{ type: "text_delta", text: value }] };
}

type Block = { start: Record<string, unknown>; deltas?: unknown[] };

function step(blocks: Block[], stop_reason = "end_turn") {
  const events = blocks.flatMap(({ start, deltas = [] }, index) => [
    { type: "content_block_start", index, content_block: start },
    ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
    { type: "content_block_stop", index },
  ]);
  betaStreamMock.mockReturnValueOnce({
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
    finalMessage: async () => ({
      stop_reason,
      content: blocks.map(({ start }) => start),
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
}

async function report(extraTools: LlmTool[] = []) {
  const timeline: unknown[] = [];
  const adapter = createAnthropicProviderAdapter({ apiKey: "sk-ant-test", mcpMode: "native" });
  await adapter.stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [
      { type: "mcp", serverLabel: first.serverLabel, serverUrl: "https://glimmer.invalid/mcp", headers: {} },
      { type: "mcp", serverLabel: second.serverLabel, serverUrl: "https://spark.invalid/mcp", headers: {} },
      ...extraTools,
    ],
    onTextDelta: (delta) => { timeline.push(delta); },
    onToolCall: (call) => { timeline.push(call); },
    onToolResult: (output) => { timeline.push(output); },
    onStepStart: vi.fn(),
    onStepEnd: vi.fn(),
    onError: vi.fn(),
  });
  return timeline;
}

describe("provider-run MCP tools in stream()", () => {
  it("reports the pair once at the result, between text deltas", async () => {
    step([
      use(first, ['{"shade":', '"blue"}']),
      text("before"),
      result(first, [
        { type: "text", text: "sky" },
        { type: "image", source: { type: "url", url: "https://glimmer.invalid/x" } },
        { type: "text", text: "sea" },
      ]),
      text("after"),
    ]);
    expect(await report()).toEqual([
      "before",
      { ...first, arguments: { shade: "blue" } },
      { ...first, result: "sky\nsea" },
      "after",
    ]);
  });

  it("matches out-of-order results by id and ignores unmatched blocks", async () => {
    step([
      result({ ...first, id: "mcptoolu_unknown" }, "unknown"),
      use(first, [], { n: 1 }),
      use(second, ['{"n":2}']),
      result(second, "two"),
      result(first, "one"),
      use({ ...second, id: "mcptoolu_pending" }),
    ]);
    expect(await report()).toEqual([
      { ...second, arguments: { n: 2 } },
      { ...second, result: "two" },
      { ...first, arguments: { n: 1 } },
      { ...first, result: "one" },
    ]);
  });

  it("reports error text and falls back to start input for malformed JSON", async () => {
    step([
      use(first, ['{"shade":'], { shade: "red" }),
      result(first, [{ type: "text", text: "missing shade" }], true),
    ]);
    expect(await report()).toEqual([
      { ...first, arguments: { shade: "red" } },
      { ...first, result: "missing shade" },
    ]);
  });

  it("preserves long string results verbatim", async () => {
    const output = "  " + "x".repeat(9000) + "\n";
    step([use(), result(first, output)]);
    expect(await report()).toEqual([
      { ...first, arguments: {} },
      { ...first, result: output },
    ]);
  });

  it.each(["pause_turn", "tool_use"])("retains calls and suppresses replays across %s", async (reason) => {
    step([use(first, ['{"n":3}'])], reason);
    step([text("resumed"), result(first, "three")], "pause_turn");
    step([use(), result(first, "duplicate"), text("done")]);
    expect(await report()).toEqual([
      "resumed",
      { ...first, arguments: { n: 3 } },
      { ...first, result: "three" },
      "done",
    ]);
  });

  it("keeps a function tool's arguments separate from the following MCP input", async () => {
    const execute = vi.fn(async (_args: Record<string, unknown>) => ({}));
    const local = { id: "toolu_local", name: "mix_twinkles" };
    step([
      use({ ...local, serverLabel: "" }, ['{"local":1}'], {}, "tool_use"),
      use(first, ['{"remote":2}']),
      result(first, "ok"),
    ], "tool_use");
    step([text("done")]);
    const timeline = await report([{
      name: local.name,
      description: "Mix twinkles",
      parameters: { type: "object", properties: { local: { type: "number" } } },
      execute,
    }]);
    expect(execute).toHaveBeenCalledWith({ local: 1 });
    expect(timeline).toContainEqual({ ...local, arguments: { local: 1 } });
    expect(timeline).toContainEqual({ ...first, arguments: { remote: 2 } });
  });
});
