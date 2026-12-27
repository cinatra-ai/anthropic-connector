/**
 * Ends the stream of one model step when the caller stops the answer.
 *
 * The provider calls MCP tools itself while it streams. Its connection is therefore not
 * cut while such a call runs: the call is finished first, and the stream ends with its
 * result, before the model can begin the next one. This is why the signal is not
 * handed to the SDK, which would cut the connection at once (cinatra-ai/cinatra#7836).
 */
export function streamStop(signal: AbortSignal | undefined, stream: { abort(): void }) {
  const running = new Set<string>();
  let ended = false;
  const end = () => {
    if (ended || !signal?.aborted || running.size > 0) return;
    ended = true;
    stream.abort();
  };
  signal?.addEventListener("abort", end);
  end();
  return {
    callBegins: (id: string) => void running.add(id),
    callEnds: (id: string) => {
      running.delete(id);
      end();
    },
    release: () => signal?.removeEventListener("abort", end),
  };
}
