import { afterEach, expect, it, vi } from "vitest";

vi.mock("../telemetry", () => ({ writeAnthropicLogFile: vi.fn(async () => {}) }));

import { createAnthropicProviderAdapter } from "../adapter/anthropic-adapter";

/**
 * A stop while the provider streams (cinatra-ai/cinatra#7836). The SDK is the real one;
 * only the network is replaced, and it breaks off like a real one when it is aborted.
 */
let push: (...events: Array<{ type: string } & Record<string, unknown>>) => void;
/** The provider ends this response by itself. */
let complete: () => void;
let closed = false;
let requests = 0;

afterEach(() => vi.unstubAllGlobals());

async function answer(caller = new AbortController()) {
  closed = false;
  requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    requests += 1;
    if (init?.signal?.aborted) throw init.signal.reason;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (...events) => {
          if (closed) return;
          // One push is one packet.
          controller.enqueue(new TextEncoder().encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")));
        };
        complete = () => controller.close();
        init?.signal?.addEventListener("abort", () => {
          closed = true;
          controller.error(init.signal!.reason);
        });
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }));
  const seen: string[] = [];
  const onError = vi.fn();
  index = 0;
  const adapter = createAnthropicProviderAdapter({ apiKey: "test-only", mcpMode: "native" });
  const finished = adapter.stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [{ type: "mcp", serverLabel: "lab", serverUrl: "https://lab.invalid/mcp", headers: {} }],
    signal: caller.signal,
    onTextDelta: (delta) => void seen.push(delta),
    onToolCall: (call) => void seen.push(`call ${call.name}`),
    onToolResult: (output) => void seen.push(`result ${output.result}`),
    onStepStart: () => void seen.push("step"),
    onStepEnd: vi.fn(),
    onError,
  });
  return { caller, seen, onError, finished };
}
/** Lets what was sent arrive. */
const arrive = () => new Promise((resolve) => setTimeout(resolve, 20));

let index = 0;
const block = (content_block: Record<string, unknown>, ...deltas: unknown[]) => {
  const at = index++;
  return [
    { type: "content_block_start", index: at, content_block },
    ...deltas.map((delta) => ({ type: "content_block_delta", index: at, delta })),
    { type: "content_block_stop", index: at },
  ];
};
const START = [{
  type: "message_start",
  message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } },
}];
const PAUSE = [
  { type: "message_delta", delta: { stop_reason: "pause_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];
const TEXT = (text: string) => block({ type: "text", text: "" }, { type: "text_delta", text });
const BEGIN = (id: string, name: string) => block({ type: "mcp_tool_use", id, name, server_name: "lab", input: {} });
const FINISH = (id: string, _name: string, output: string) =>
  block({ type: "mcp_tool_result", tool_use_id: id, is_error: false, content: [{ type: "text", text: output }] });

it("a stop ends the stream at once when no tool runs", async () => {
  const { caller, seen, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...TEXT("Hello"));
  await vi.waitFor(() => expect(seen).toContain("Hello"));
  caller.abort();
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "Hello"]);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("a tool that the provider runs is finished and reported, and then the connection is closed", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("a", "change_schedule", "changed"));
  await finished;
  // Nothing more is asked of the provider. What it does without a connection is not shown here.
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(requests).toBe(1);
});

it("a call that arrives in one packet with the last result has begun: it is finished and reported too", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "change_schedule", "changed"), ...BEGIN("b", "send_mail"));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("b", "send_mail", "sent"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed", "call send_mail", "result sent"]);
});

it("a call that arrives complete in one packet with the last result is reported too", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "change_schedule", "changed"), ...BEGIN("b", "send_mail"), ...FINISH("b", "send_mail", "sent"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed", "call send_mail", "result sent"]);
});

it("a call that is open when its step ends gets its result in the next step, which is not announced after a stop", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...PAUSE);
  complete();
  await vi.waitFor(() => expect(requests).toBe(2));
  await arrive();
  expect(closed).toBe(false);
  index = 0;
  push(...START, ...FINISH("a", "change_schedule", "changed"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(requests).toBe(2);
});

it("of two tools that run at the same time both are finished", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "read_one"), ...BEGIN("b", "read_two"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "read_one", "one"));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("b", "read_two", "two"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call read_one", "result one", "call read_two", "result two"]);
});

it("a stop that came before the request ends it too", async () => {
  const caller = new AbortController();
  caller.abort();
  const { seen, onError, finished } = await answer(caller);
  await finished;
  expect(seen).toEqual(["step"]);
  expect(onError).toHaveBeenCalledTimes(1);
});
