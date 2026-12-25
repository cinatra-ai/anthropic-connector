/**
 * How the text blocks of one answer become its text: the same for a call and for a row
 * of a batch (cinatra-ai/cinatra#7055).
 */
export type AnswerBlocks = { stop_reason?: string | null; content?: unknown };

/** The text blocks of an answer; none when its content is no list. */
function textBlocks(content: unknown): Array<{ type: "text"; text?: unknown }> {
  return Array.isArray(content) ? content.filter((block) => block?.type === "text") : [];
}

/** All text blocks of an answer as one text; null when it has none. */
export function allText({ content }: AnswerBlocks): string | null {
  const parts = textBlocks(content).flatMap(({ text }) => (typeof text === "string" ? [text] : []));
  return parts.length > 0 ? parts.join("") : null;
}

/**
 * The text of an answer in a JSON format: the last text block, because an earlier one
 * can hold JSON or a remark around a tool call. None when the provider says that the
 * answer does not fit the schema, and none when it ends with a tool call or a paused
 * turn: its text is a remark then, and the answer would still come.
 *
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs and its page
 * "Troubleshooting", read on 2026-12-25.
 */
export function jsonText({ stop_reason, content }: AnswerBlocks): string | null {
  if (["schema_enforcement_failed", "tool_use", "pause_turn"].includes(stop_reason ?? "")) return null;
  const text = textBlocks(content).at(-1)?.text;
  return typeof text === "string" && text ? text : null;
}
