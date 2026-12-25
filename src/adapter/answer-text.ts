// How the text of an answer is read from its blocks (cinatra-ai/cinatra#7055).
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs and its
// page "Troubleshooting", read on 2026-12-25.

type Answer = { stop_reason?: string | null; content?: unknown };

/** None when the provider says that the answer does not fit its schema. */
function textsOf({ stop_reason, content }: Answer): string[] {
  if (stop_reason === "schema_enforcement_failed" || !Array.isArray(content)) return [];
  return (content as Array<{ type?: unknown; text?: unknown } | null>).flatMap((block) =>
    block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
  );
}

/** All text blocks of an answer as one text; null when it has none. */
export function allText(answer: Answer): string | null {
  const texts = textsOf(answer);
  return texts.length > 0 ? texts.join("") : null;
}

/**
 * The text of an answer in a JSON format: the last text block, because an earlier
 * one can hold JSON or a remark around a tool call.
 */
export function jsonText(answer: Answer): string | null {
  return textsOf(answer).at(-1) || null;
}
