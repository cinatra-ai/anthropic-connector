// How the text of an answer is read from its blocks (cinatra-ai/cinatra#7055).

type Answer = { stop_reason?: string | null; content?: Array<{ type?: string; text?: string }> };

const textsOf = (answer: Answer): string[] =>
  (answer.content ?? []).flatMap(({ type, text }) => (type === "text" && typeof text === "string" ? [text] : []));

/** All text blocks of an answer as one text; null when it has none. */
export function allText(answer: Answer): string | null {
  const texts = textsOf(answer);
  return texts.length > 0 ? texts.join("") : null;
}

/**
 * The text of an answer in a JSON format: the last text block, because an earlier
 * one can hold unfinished JSON or a remark around a tool call; none when the
 * provider says that the answer does not fit the schema.
 *
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs and its
 * page "Troubleshooting", read on 2026-12-25.
 */
export function jsonText(answer: Answer): string | null {
  if (answer.stop_reason === "schema_enforcement_failed") return null;
  return textsOf(answer).at(-1) || null;
}
