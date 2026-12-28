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
let drop: () => void;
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
        drop = () => controller.error(new Error("the connection broke"));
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
  const steps: string[] = [];
  const runHostTool = vi.fn(async () => "ran");
  index = 0;
  const adapter = createAnthropicProviderAdapter({ apiKey: "test-only", mcpMode: "native" });
  const finished = adapter.stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [{ type: "mcp", serverLabel: "lab", serverUrl: "https://lab.invalid/mcp", headers: {} },
      { name: "host_tool", description: "d", parameters: { type: "object", properties: {} }, execute: runHostTool }] as never,
    signal: caller.signal,
    onTextDelta: (delta) => void seen.push(delta),
    onToolCall: (call) => void seen.push(`call ${call.name}`),
    onToolResult: (output) => void seen.push(`result ${output.result}`),
    onStepStart: (step) => { seen.push("step"); steps.push(`start ${step}`); },
    onStepEnd: (step) => void steps.push(`end ${step}`),
    onError,
  });
  return { caller, seen, steps, onError, runHostTool, finished };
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
const END = (stop_reason: string) => [
  { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];
const PAUSE = END("pause_turn");
const TEXT = (text: string) => block({ type: "text", text: "" }, { type: "text_delta", text });
const BEGIN = (id: string, name: string) => block({ type: "mcp_tool_use", id, name, server_name: "lab", input: {} });
/** The model still writes the call's arguments. */
const WRITE = (id: string, name: string) =>
  block({ type: "mcp_tool_use", id, name, server_name: "lab", input: {} }, { type: "input_json_delta", partial_json: "{" }).slice(0, -1);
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

it.each([["end_turn"], ["pause_turn"]])("the step that only brings an open call's result has no start and no end, also when it is complete before the stop can end it: %s", async (reason) => {
  const { caller, seen, steps, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...PAUSE);
  complete();
  await vi.waitFor(() => expect(requests).toBe(2));
  await arrive();
  index = 0;
  push(...START, ...FINISH("a", "change_schedule", "changed"), ...TEXT("Done"), ...END(reason));
  complete();
  await finished;
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(steps).toEqual(["start 1", "end 1"]);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(requests).toBe(2);
});

it.each(["pause_turn", "end_turn", "tool_use"])("a response that is complete before a stop can end it reports its calls and nothing else: %s", async (reason) => {
  const { caller, seen, steps, onError, runHostTool, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "change_schedule", "changed"),
    ...(reason === "tool_use" ? block({ type: "tool_use", id: "t", name: "host_tool", input: {} }) : TEXT("Done")), ...END(reason));
  complete();
  await finished;
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(steps).toEqual(["start 1", "end 1"]);
  expect(runHostTool).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
});

it("a call that is open beside a call of the caller's tool gets no further request: the tool does not run any more", async () => {
  const { caller, seen, onError, runHostTool, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...block({ type: "tool_use", id: "t", name: "host_tool", input: {} }), ...END("tool_use"));
  complete();
  await finished;
  expect(seen).toEqual(["step"]);
  expect(runHostTool).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
});

it("no answer text goes out after a stop, neither while a tool runs nor beside its result", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...TEXT("Before"), ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...TEXT("meanwhile"));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("a", "change_schedule", "changed"), ...TEXT("Done"));
  await finished;
  expect(seen).toEqual(["step", "Before", "call change_schedule", "result changed"]);
});

it("a call that was finished is reported when the connection breaks after a stop while another one runs", async () => {
  const { caller, seen, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "read_one"), ...BEGIN("b", "read_two"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "read_one", "one"));
  await arrive();
  drop();
  await finished;
  expect(seen).toEqual(["step", "call read_one", "result one"]);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
});

it.each([[["a", "one"], ["b", "two"]], [["b", "two"], ["a", "one"]]])("of two tools that run at the same time both are finished, %j first", async (...ends) => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "read_a"), ...BEGIN("b", "read_b"));
  await arrive();
  caller.abort();
  const [[first, one], [second, two]] = ends;
  push(...FINISH(first!, `read_${first}`, one!));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH(second!, `read_${second}`, two!));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", `call read_${first}`, `result ${one}`, `call read_${second}`, `result ${two}`]);
});

it("a call whose arguments are still being written does not start any more", async () => {
  const { caller, seen, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...WRITE("a", "send_mail"));
  await arrive();
  caller.abort();
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step"]);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("a running call is finished, and one whose arguments are still being written does not start any more", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"), ...WRITE("b", "send_mail"));
  await arrive();
  caller.abort();
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("a", "change_schedule", "changed"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(requests).toBe(1);
});

it("a stop that came before the request ends it too", async () => {
  const caller = new AbortController();
  caller.abort();
  const { seen, onError, finished } = await answer(caller);
  await finished;
  expect(seen).toEqual(["step"]);
  expect(onError).toHaveBeenCalledTimes(1);
});
