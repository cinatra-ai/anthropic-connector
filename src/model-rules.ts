// What this connector knows about Claude model ids: which model its default is,
// which models think, which effort they take, how long an answer can be and which
// models refuse a temperature. Model names change, so each rule stands here once,
// with the page it follows and the day that page was read.

import type { GenerateInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

/** The efforts a caller can name. */
export type ClaudeEffort = NonNullable<GenerateInput["reasoningEffort"]>;

/** The effort of a call whose caller names none. */
export const DEFAULT_CLAUDE_EFFORT: ClaudeEffort = "medium";

/**
 * The default model of a process that has not read the model list yet or cannot
 * read it. It equals `cinatra.llmProvider.models.default` in package.json; a test
 * keeps the two in step.
 */
export const DECLARED_DEFAULT_CLAUDE_MODEL = "claude-opus-5-6";

/** What the model list states about a model, as far as this connector reads it. */
export type ListedClaudeModel = {
  id: string;
  display_name?: string;
  /** The line the model belongs to, such as "opus"; null when it belongs to none. */
  line?: string | null;
  lifecycle?: string;
};

/**
 * The version in an id of the form `claude-<line>-<major>[-<minor>]`, or null for
 * every other id. Ids before 4.6 can end in the date of the snapshot.
 *
 * https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions,
 * read on 2026-12-25.
 */
function parse(model: string): { line: string; major: number; minor: number; dated: boolean } | null {
  const match = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(-\d{8})?$/.exec(model);
  if (!match) return null;
  return { line: match[1], major: Number(match[2]), minor: Number(match[3] ?? 0), dated: match[4] !== undefined };
}

/** Whether `model` is of this version or a later one. */
function isFrom(model: string, major: number, minor: number): boolean {
  const version = parse(model);
  return version !== null && (version.major > major || (version.major === major && version.minor >= minor));
}

/**
 * The newest model of the Opus line in `models`, or null when the list holds none.
 * Opus is the model Anthropic names to start with for most work. The list states
 * the line of each model and whether it is on its way out; an id with a date or any
 * other addition never matches.
 *
 * https://platform.claude.com/docs/en/about-claude/models/overview and
 * https://platform.claude.com/docs/en/api/models/list, read on 2026-12-25.
 */
export function newestOpusModel(models: readonly ListedClaudeModel[]): string | null {
  let newest: { id: string; major: number; minor: number } | null = null;
  for (const { id, line, lifecycle } of models) {
    const version = parse(id);
    if (!version || version.dated || version.line !== "opus") continue;
    if (line !== undefined && line !== "opus") continue;
    if (lifecycle !== undefined && lifecycle !== "active") continue;
    if (!newest || version.major > newest.major || (version.major === newest.major && version.minor > newest.minor)) {
      newest = { id, major: version.major, minor: version.minor };
    }
  }
  return newest?.id ?? null;
}

/**
 * Whether the setup page offers a listed model as the default one: a Claude model that
 * is no preview and not on its way out. The page of the list says of a deprecated model
 * that it is "closed to new adopters".
 *
 * https://platform.claude.com/docs/en/api/models/list, read on 2026-12-25.
 */
export function isSelectableModel({ id, lifecycle = "active" }: ListedClaudeModel): boolean {
  return id.startsWith("claude-") && !id.includes("preview") && lifecycle === "active";
}

/** The value the setup page's select sends for "no model chosen". */
export const LATEST_MODEL_OPTION = "latest";

/**
 * Whether `model` thinks when a request says nothing about thinking, as every
 * request of this connector does. That holds for every model from version 5 on. An
 * id this rule cannot place counts as one that does not.
 *
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 * ("Thinking types by model"), read on 2026-12-25.
 */
export function thinks(model: string): boolean {
  return isFrom(model, 5, 0);
}

/**
 * The effort to send for `model`: the caller's, else medium, or undefined when the
 * model takes none. Opus takes an effort from 4.5 on, every other line from 4.6 on;
 * each of these models takes low, medium and high.
 *
 * https://platform.claude.com/docs/en/build-with-claude/effort, read on 2026-12-25.
 */
export function effortFor(model: string, asked?: ClaudeEffort): ClaudeEffort | undefined {
  const takesEffort = isFrom(model, 4, parse(model)?.line === "opus" ? 5 : 6);
  return takesEffort ? (asked ?? DEFAULT_CLAUDE_EFFORT) : undefined;
}

/**
 * Room for the thinking, which counts toward the output limit. Anthropic says to
 * leave room and names no number for medium effort. This is the limit its own
 * examples set for a whole answer with thinking.
 *
 * https://platform.claude.com/docs/en/build-with-claude/thinking, read on 2026-12-25.
 */
export const THINKING_RESERVE_TOKENS = 16_000;

/**
 * The longest output of the models that think.
 *
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 * ("Output limit"), read on 2026-12-25.
 */
export const MAX_OUTPUT_TOKENS = 128_000;

/** The answer's limit when the caller names none; the API requires one. */
export const DEFAULT_ANSWER_TOKENS = 4096;

/**
 * The output limit to send for a caller's limit, which means the answer: for a
 * model that thinks, the caller's limit and the reserve, up to the model's own
 * maximum. Every other model gets the caller's limit unchanged.
 */
export function outputLimitFor(model: string, answerLimit: number = DEFAULT_ANSWER_TOKENS): number {
  if (!thinks(model)) return answerLimit;
  return Math.min(answerLimit + THINKING_RESERVE_TOKENS, MAX_OUTPUT_TOKENS);
}

/**
 * Whether `model` takes a temperature. Models from version 4.7 on refuse every
 * value but 1, which is their own.
 *
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 * ("Sampling parameters"), read on 2026-12-25.
 */
export function takesTemperature(model: string): boolean {
  return !isFrom(model, 4, 7);
}
