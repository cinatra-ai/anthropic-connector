import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../telemetry", () => ({ writeAnthropicLogFile: vi.fn(async () => {}) }));

import { writeAnthropicLogFile } from "../telemetry";
import { createAnthropicProviderAdapter } from "../adapter/anthropic-adapter";

/**
 * A stop while the provider streams (cinatra-ai/cinatra#7836), one group for each sentence of
 * the rule in `../adapter/stream-stop.ts`. The SDK is the real one; only the network is
 * replaced, and it breaks off like a real one when it is aborted.
 */
type Event = { type: string } & Record<string, unknown>;
/** Sends events in one packet. */
let push: (...events: Event[]) => void;
/** The provider ends this response by itself. */
let close: () => void;
/** The connection breaks. */
let drop: () => void;
let aborted = false;
/** The bodies of the requests. */
let requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
let index = 0;

beforeEach(() => {
  vi.mocked(writeAnthropicLogFile).mockClear();
  aborted = false;
  requests = [];
});
afterEach(() => vi.unstubAllGlobals());

/** Starts an answer and records what the caller gets, in its order. */
function start(signal?: AbortSignal, on: { text?: (text: string) => void; tool?: (name: string) => void } = {}) {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (...events) =>
          controller.enqueue(new TextEncoder().encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")));
        close = () => controller.close();
        drop = () => controller.error(new Error("the connection broke"));
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          controller.error(init.signal!.reason);
        });
      },
    });
    index = 0;
    requests.push(JSON.parse(String(init?.body)));
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }));
  const seen: string[] = [];
  const hostTool = (name: string) => ({
    name,
    description: "d",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      on.tool?.(name);
      return `${name} ran`;
    },
  });
  const finished = createAnthropicProviderAdapter({ apiKey: "test-only", mcpMode: "native" }).stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [{ type: "mcp", serverLabel: "lab", serverUrl: "https://lab.invalid/mcp", headers: {} }, hostTool("first"), hostTool("second")] as never,
    signal,
    onTextDelta: (text) => { seen.push(`text ${text}`); on.text?.(text); },
    onToolCall: (call) => void seen.push(`call ${call.name} ${JSON.stringify(call.arguments)}`),
    onToolResult: (output) => void seen.push(`result ${output.name} ${output.result}`),
    onStepStart: (step) => void seen.push(`start ${step}`),
    onStepEnd: (step) => void seen.push(`end ${step}`),
    onUsageData: (usage) => void seen.push(`usage ${usage.inputTokens}`),
    onError: () => void seen.push("error"),
  });
  return { seen, finished };
}
/** Waits for a request of the adapter. */
const request = (count: number) => vi.waitFor(() => expect(requests).toHaveLength(count));
/** The adapter ends the answer by itself, and soon. */
const ended = async (finished: Promise<void>) => {
  const late = new Promise((resolve) => setTimeout(resolve, 1000, "still streams"));
  expect(await Promise.race([finished.then(() => "ended"), late])).toBe("ended");
};
/** Lets what was sent arrive. */
const arrive = () => new Promise((resolve) => setTimeout(resolve, 20));

const block = (content_block: Record<string, unknown>, ...deltas: unknown[]): Event[] => {
  const at = index++;
  return [
    { type: "content_block_start", index: at, content_block },
    ...deltas.map((delta) => ({ type: "content_block_delta", index: at, delta })),
    { type: "content_block_stop", index: at },
  ];
};
const START: Event[] = [{
  type: "message_start",
  message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 7, output_tokens: 1 } },
}];
const END = (stop_reason: string): Event[] => [
  { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];
const TEXT = (text: string) => block({ type: "text", text: "" }, { type: "text_delta", text });
const THINKING = () => block({ type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "why" });
/** The arguments are complete. */
const BEGIN = (id: string) =>
  block({ type: "mcp_tool_use", id, name: `tool_${id}`, server_name: "lab", input: {} }, { type: "input_json_delta", partial_json: "{}" });
/** The model still writes the call's arguments; `WRITTEN` ends them. */
const WRITE = (id: string) => BEGIN(id).slice(0, -1);
const WRITTEN = (): Event[] => [{ type: "content_block_stop", index: index - 1 }];
const FINISH = (id: string, output: string) =>
  block({ type: "mcp_tool_result", tool_use_id: id, is_error: false, content: [{ type: "text", text: output }] });
const HOST_CALL = (name: string) => block({ type: "tool_use", id: name, name, input: {} }, { type: "input_json_delta", partial_json: "{}" });

describe("after a stop nothing more of the answer goes to the caller", () => {
  it.each(["tool_use", "pause_turn", "end_turn"])("no text, no thinking, no end of the step and no tool of the caller, also from the packet with the last result: %s", async (reason) => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...TEXT("before"), ...BEGIN("a"));
    await arrive();
    caller.abort();
    push(...TEXT("while the call runs"));
    await arrive();
    push(...FINISH("a", "one"), ...THINKING(), ...TEXT("beside the result"), ...(reason === "tool_use" ? HOST_CALL("first") : []), ...END(reason));
    close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "text before", "call tool_a {}", "result tool_a one", "usage 7", "error"]);
    expect(requests).toHaveLength(1);
  });

  it("no text of the same packet after the word at which the caller stopped", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { text: () => caller.abort() });
    await request(1);
    push(...START, ...TEXT("one"), ...TEXT("two"));
    await ended(finished);
    expect(seen).toEqual(["start 1", "text one", "error"]);
  });

  it("a tool of the caller that runs is finished; the next one and the next step do not start", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { tool: () => caller.abort() });
    await request(1);
    push(...START, ...HOST_CALL("first"), ...HOST_CALL("second"), ...END("tool_use"));
    close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "end 1", "call first {}", 'result first "first ran"', "usage 7", "error"]);
    expect(requests).toHaveLength(1);
  });
});

describe("a call whose arguments were complete before the stop is waited for, and its result is reported once", () => {
  it.each([["a", "b"], ["b", "a"]])("of two calls, %s ends first and then %s", async (first, second) => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...FINISH(first, "one"));
    await arrive();
    expect(aborted).toBe(false);
    push(...FINISH(second, "two"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", `call tool_${first} {}`, `result tool_${first} one`, `call tool_${second} {}`, `result tool_${second} two`, "error"]);
  });

  it("two calls that end in one packet", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...FINISH("b", "two"), ...FINISH("a", "one"));
    await ended(finished);
    expect(seen).toEqual(["start 1", "call tool_b {}", "result tool_b two", "call tool_a {}", "result tool_a one", "error"]);
  });

  it("a result of a further call that stands in the packet with the last result is reported too", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"));
    await arrive();
    caller.abort();
    await arrive();
    push(...FINISH("a", "one"), ...BEGIN("c"), ...FINISH("c", "three"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "call tool_c {}", "result tool_c three", "error"]);
  });

  it("a call that arrived in one packet with the word at which the caller stopped", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { text: () => caller.abort() });
    await request(1);
    push(...START, ...TEXT("stop here"), ...BEGIN("a"));
    await arrive();
    expect(aborted).toBe(false);
    push(...FINISH("a", "one"));
    await ended(finished);
    expect(seen).toEqual(["start 1", "text stop here", "call tool_a {}", "result tool_a one", "error"]);
  });

  it("a call that gets its result only in the next step", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...FINISH("b", "two"), ...END("pause_turn"));
    close();
    await request(2);
    await arrive();
    expect(aborted).toBe(false);
    push(...START, ...TEXT("beside the result"), ...FINISH("a", "one"), ...TEXT("after it"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "call tool_b {}", "result tool_b two", "call tool_a {}", "result tool_a one", "error"]);
    expect(requests).toHaveLength(2);
  });

  it("a call that gets its result only in the next step, beside tools of the caller that do not start", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"));
    await arrive();
    caller.abort();
    push(...HOST_CALL("first"), ...HOST_CALL("second"), ...END("tool_use"));
    close();
    await request(2);
    // Anthropic asks for a result of each call of the caller's tools before it goes on.
    expect(requests[1]!.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "first", is_error: true }, { type: "tool_result", tool_use_id: "second", is_error: true }],
    });
    push(...START, ...FINISH("a", "one"), ...END("end_turn"));
    close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "usage 7", "error"]);
    expect(requests).toHaveLength(2);
  });

  it("a call that gets its result only in the next step, when the stop comes while a tool of the caller runs", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { tool: () => caller.abort() });
    await request(1);
    push(...START, ...BEGIN("a"), ...HOST_CALL("first"), ...HOST_CALL("second"), ...END("tool_use"));
    close();
    await request(2);
    expect(requests[1]!.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "first", content: '"first ran"' }, { type: "tool_result", tool_use_id: "second", is_error: true }],
    });
    push(...START, ...FINISH("a", "one"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "end 1", "call first {}", 'result first "first ran"', "call tool_a {}", "result tool_a one", "error"]);
    expect(requests).toHaveLength(2);
  });

  it("the first of two calls, when the connection breaks before the second one ends", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...TEXT("meanwhile"), ...FINISH("a", "one"));
    await arrive();
    drop();
    await ended(finished);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "error"]);
    expect(requests).toHaveLength(1);
  });
});

describe("when no such call is open the stream ends and no further request goes out", () => {
  it("at once, when no call runs", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...TEXT("before"));
    await arrive();
    caller.abort();
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "text before", "error"]);
    expect(requests).toHaveLength(1);
  });

  it("at once, when the arguments of a call are not complete", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...WRITE("a"));
    await arrive();
    caller.abort();
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "error"]);
  });

  it("with the last result, also beside a call whose arguments were complete only after the stop", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...WRITE("b"));
    await arrive();
    caller.abort();
    await arrive();
    push(...WRITTEN());
    await arrive();
    expect(aborted).toBe(false);
    push(...FINISH("a", "one"), ...BEGIN("c"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "error"]);
    expect(requests).toHaveLength(1);
  });

  it("before the first request, when the stop came before it", async () => {
    const { seen, finished } = start(AbortSignal.abort());
    await ended(finished);
    expect(seen).toEqual(["error"]);
    expect(requests).toHaveLength(0);
    expect(writeAnthropicLogFile).not.toHaveBeenCalled();
  });
});

it.each([["no signal", undefined], ["a signal that is not used", new AbortController().signal]])("without a stop the caller gets the whole answer: %s", async (_name, signal) => {
  const { seen, finished } = start(signal);
  await request(1);
  push(...START, ...TEXT("Hello"), ...BEGIN("a"), ...FINISH("a", "one"), ...BEGIN("b"), ...HOST_CALL("first"), ...HOST_CALL("second"), ...END("tool_use"));
  close();
  await request(2);
  push(...START, ...FINISH("b", "two"), ...TEXT("More"), ...END("pause_turn"));
  close();
  await request(3);
  push(...START, ...TEXT("Done"), ...END("end_turn"));
  close();
  await finished;
  expect(seen).toEqual([
    "start 1", "text Hello", "call tool_a {}", "result tool_a one", "end 1",
    "call first {}", 'result first "first ran"', "call second {}", 'result second "second ran"',
    "start 2", "call tool_b {}", "result tool_b two", "text More", "end 2",
    "start 3", "text Done", "end 3", "usage 7",
  ]);
  expect(aborted).toBe(false);
});
