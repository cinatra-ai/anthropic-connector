import type { LlmCitation, LlmStreamCallbacks } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

/**
 * What a stop of the caller does to an answer that streams (cinatra-ai/cinatra#7836):
 *
 * 1. Nothing more of the answer goes to the caller: no text, no start or end of a step, no
 *    start of a tool.
 * 2. An MCP call that the provider runs itself, and whose arguments were complete before the
 *    stop, is waited for. Its result is reported once.
 * 3. When no such call is open, the stream ends and no further request goes out.
 * 4. Without a stop nothing changes.
 *
 * The signal is not handed to the SDK, which would cut the connection in the middle of a call.
 */

/** The parts of the answer that the caller no longer gets after a stop. */
export function answerUntilStop(input: LlmStreamCallbacks & { signal?: AbortSignal }) {
  const stopped = () => input.signal?.aborted === true;
  return {
    stopped,
    onTextDelta: (delta: string) => {
      if (!stopped()) input.onTextDelta(delta);
    },
    onStepStart: (step: number) => {
      if (!stopped()) input.onStepStart(step);
    },
    onStepEnd: (step: number) => {
      if (!stopped()) input.onStepEnd(step);
    },
    onCitations: (citations: LlmCitation[]) => {
      if (!stopped()) input.onCitations?.(citations);
    },
  };
}

/** Ends the connection after a stop, as soon as no call is open that had begun before it. */
export function streamStop(signal: AbortSignal | undefined) {
  /** The calls whose arguments are complete and whose result has not come. */
  const open = new Set<string>();
  /** The stop is in effect. A call that begins from now on is not waited for. */
  let inEffect = false;
  let stream: { abort(): void } | undefined;

  const endIfDone = () => {
    if (inEffect && open.size === 0) stream?.abort();
  };
  const takeEffect = () => {
    inEffect = true;
    endIfDone();
  };
  // What has arrived in one packet is read before the connection ends: a result can be in it.
  const afterPacket = (then: () => void) => void setTimeout(then, 0);
  const onStop = () => afterPacket(takeEffect);

  return {
    /** Follows the stream of one request. The returned function lets go of it. */
    follow(next: { abort(): void }) {
      stream = next;
      if (signal?.aborted) takeEffect();
      else signal?.addEventListener("abort", onStop, { once: true });
      return () => {
        stream = undefined;
        signal?.removeEventListener("abort", onStop);
      };
    },
    /** The arguments of a call are complete: the provider runs it. */
    callBegan(id: string) {
      if (!inEffect) open.add(id);
    },
    /** The result of a call has come. */
    callEnded(id: string) {
      open.delete(id);
      if (inEffect) afterPacket(endIfDone);
    },
    isWaiting: () => open.size > 0,
  };
}

export const stoppedError = () => new Error("The answer was stopped before it was complete.");
