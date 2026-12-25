import { redactAuthorizationDeep } from "./log-redaction";
import { ANTHROPIC_LOG_CAPTURE_CHANNEL } from "./log-capture-channel";
import { getAnthropicDeps } from "./deps";

export const ANTHROPIC_LOGGING_CONFIG_KEY = "anthropic-logging";

// Read the setting for every entry so a change takes effect across processes.
// Logging is on unless a person switched it off.
export function isAnthropicLoggingEnabled(): boolean {
  const config = getAnthropicDeps().readConnectorConfigFromDatabase<{ enabled?: boolean }>(
    ANTHROPIC_LOGGING_CONFIG_KEY,
    {},
  );
  return config.enabled !== false;
}

export function getAnthropicLoggingSettings() {
  return {
    enabled: isAnthropicLoggingEnabled(),
    directory: getAnthropicDeps().captureLogDirectory?.(ANTHROPIC_LOG_CAPTURE_CHANNEL) ?? "",
  };
}

export async function saveAnthropicLoggingSettings(enabled: boolean) {
  getAnthropicDeps().writeConnectorConfigToDatabase(ANTHROPIC_LOGGING_CONFIG_KEY, { enabled });
  if (enabled) {
    console.warn("Anthropic logging writes full request and response bodies to a local log file.");
  }
}

export async function writeAnthropicLogFile(input: {
  label: string;
  kind: "request" | "response";
  body: unknown;
}) {
  if (!isAnthropicLoggingEnabled()) {
    return;
  }

  const rawContent = typeof input.body === "string" ? { raw: input.body } : input.body;
  // Strip Bearer tokens from MCP headers / authorization_token before the entry
  // leaves this connector. Provider request bodies carry the resolved
  // Authorization header for every injected MCP server.
  const content = redactAuthorizationDeep(rawContent);
  // The host's capture port owns storage: the directory, the file naming and
  // the rotation of old files.
  await getAnthropicDeps().captureLog?.(ANTHROPIC_LOG_CAPTURE_CHANNEL, {
    label: input.label,
    kind: input.kind,
    body: content,
  });
}
