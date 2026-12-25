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
  /** The read under way. Everybody who needs the list meanwhile waits for this one, so
   *  an older read can never end after a newer one. */
  reading: Promise<ListedClaudeModel[]> | null;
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

/** Why there is no list, in this connector's own words: a page and a log can show it.
 *  The provider's own text stays out, because it can quote the key. */
export class ModelListError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelListError";
  }
}

/** Asks the provider for the list. An answer that is no readable list, or that names no
 *  model, is an error: it says nothing about the models of the key. */
async function requestList(apiKey: string): Promise<ListedClaudeModel[]> {
  // One try: before a second one the SDK waits as long as the provider asks for, and the
  // time limit does not end that wait.
  const options = { signal: AbortSignal.timeout(READ_TIMEOUT_MS), maxRetries: 0 };
  const models: ListedClaudeModel[] = [];
  for await (const model of new Anthropic({ apiKey }).models.list({ limit: 1000 }, options)) {
    models.push(model);
  }
  if (models.length === 0 || models.some(({ id }) => !id?.trim())) throw new SyntaxError("no model list");
  return models;
}

async function readOnce(latest: Latest, apiKey: string): Promise<ListedClaudeModel[]> {
  try {
    const models = await requestList(apiKey);
    const newest = newestOpusModel(models);
    if (newest) {
      latest.model = newest;
    } else {
      console.warn(
        "[anthropic-connector] no model in Anthropic's list belongs to the default line; the last known one stays.",
      );
    }
    return models;
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const refused = typeof status === "number";
    // The HTTP status or the kind of error, never the message.
    console.warn(
      "[anthropic-connector] Anthropic's model list could not be read; the last known latest model stays:",
      refused ? `HTTP ${status}` : error instanceof Error ? error.name : "unknown error",
    );
    throw refused
      ? new ModelListError(
          `Anthropic refused to list its models (HTTP ${status}). ` +
            (status === 401 || status === 403 ? "Check the API key." : "Try again later."),
          status,
        )
      : new ModelListError("Anthropic's model list could not be read. Try again later.");
  } finally {
    latest.readAt = performance.now();
    latest.reading = null;
  }
}

/** The models this key can use, from the read under way or else from a new one. Every
 *  read also says which model is the latest. Throws a `ModelListError`. */
export async function listModels(apiKey: string): Promise<ListedClaudeModel[]> {
  const latest = latestFor(apiKey);
  latest.reading ??= readOnce(latest, apiKey);
  return [...(await latest.reading)];
}

/** The latest model for this key. The first call of the process and then one call a
 *  day read the list. Never throws. */
export async function latestModel(apiKey: string): Promise<string> {
  const latest = latestFor(apiKey);
  if (latest.readAt === null || performance.now() - latest.readAt >= READ_INTERVAL_MS) {
    await listModels(apiKey).catch(() => {});
  }
  return latest.model;
}

/** The model of a call that names none: the one a person chose, else the latest. */
export async function resolveClaudeDefaultModel(connection: {
  apiKey: string;
  defaultModel?: string;
}): Promise<string> {
  return connection.defaultModel || latestModel(connection.apiKey);
}
