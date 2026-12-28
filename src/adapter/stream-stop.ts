/**
 * Ends the stream of one model step when the caller stops the answer.
 *
 * The provider calls MCP tools itself while it streams. Its connection is therefore not
 * cut while such a call is open (`openCalls`): the call is finished first, and the stream
 * ends after its result. This is why the signal is not handed to the SDK, which would cut
 * the connection at once (cinatra-ai/cinatra#7836). A call that has arrived together with
 * that result has begun as well, so what has arrived is read before the stream ends.
 */
export function streamStop(
  signal: AbortSignal | undefined,
  stream: { abort(): void },
  openCalls: { readonly size: number },
) {
  let released = false;
  let ended = false;
  const end = () => {
    if (released || ended || !signal?.aborted || openCalls.size > 0) return;
    ended = true;
    stream.abort();
  };
  signal?.addEventListener("abort", end);
  end();
  return {
    /** An open call got its result. */
    callEnded: () => void setTimeout(end, 0),
    release: () => {
      released = true;
      signal?.removeEventListener("abort", end);
    },
  };
}
