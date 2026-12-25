// The default model of this connector: the newest model of its line in the
// provider's own model list (cinatra-ai/cinatra#6978). The answer stays in the
// memory of the process, one per key; nothing is stored. A list that cannot be read
// never stops a call: the last answer of this process counts, else the declared
// default.

import Anthropic from "@anthropic-ai/sdk";
import { DECLARED_DEFAULT_CLAUDE_MODEL, newestOpusModel, type ListedClaudeModel } from "./model-rules";

const READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 5_000;

type Latest = {
  /** The last answer of the list; until there is one, the declared default. */
  model: string;
  /** When the last read ended, a failed one included, on the process's own clock. */
  readAt: number | null;
  /** The read under way, which calls that arrive meanwhile share. */
  reading: Promise<void> | null;
};

const latestByKey = new Map<string, Latest>();

function latestFor(apiKey: string): Latest {
  let latest = latestByKey.get(apiKey);
  if (!latest) {
    latest = { model: DECLARED_DEFAULT_CLAUDE_MODEL, readAt: null, reading: null };
    latestByKey.set(apiKey, latest);
  }
  return latest;
}

/** The models this key can use, newest first, as the provider lists them. Whoever
 *  reads the list, the latest model of the key comes from it from then on. */
export async function listClaudeModels(apiKey: string): Promise<ListedClaudeModel[]> {
  const models: ListedClaudeModel[] = [];
  // One try: before a second one the SDK waits as long as the provider asks for, and the
  // time limit does not end that wait.
  const options = { signal: AbortSignal.timeout(READ_TIMEOUT_MS), maxRetries: 0 };
  for await (const model of new Anthropic({ apiKey }).models.list({ limit: 1000 }, options)) {
    models.push(model);
  }
  const latest = latestFor(apiKey);
  const newest = newestOpusModel(models);
  if (newest) {
    latest.model = newest;
  } else {
    console.warn(
      "[anthropic-connector] no model in Anthropic's list belongs to the default line; the last known one stays.",
    );
  }
  latest.readAt = performance.now();
  return models;
}

/** What the log says about a failed read: the HTTP status or the kind of error. Never
 *  its message, which can quote the key. */
function failureClass(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return `HTTP ${status}`;
  return error instanceof Error ? error.name : "unknown error";
}

/** The latest model for this key. The first call of the process and then one call a
 *  day read the list. Never throws. */
export async function latestClaudeModel(apiKey: string): Promise<string> {
  const latest = latestFor(apiKey);
  if (!latest.reading && (latest.readAt === null || performance.now() - latest.readAt >= READ_INTERVAL_MS)) {
    latest.reading = listClaudeModels(apiKey)
      .then(
        () => {},
        (error) => {
          latest.readAt = performance.now();
          console.warn(
            "[anthropic-connector] Anthropic's model list could not be read; the last known latest model stays:",
            failureClass(error),
          );
        },
      )
      .finally(() => {
        latest.reading = null;
      });
  }
  await latest.reading;
  return latest.model;
}

/** The model of a call that names none: the one a person chose, else the latest. */
export async function resolveClaudeDefaultModel(connection: {
  apiKey: string;
  defaultModel?: string;
}): Promise<string> {
  return connection.defaultModel || latestClaudeModel(connection.apiKey);
}
