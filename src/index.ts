import type { HostRequiredPackageDefinition } from "@cinatra-ai/sdk-extensions";
import { getAnthropicDeps } from "./deps";
import { DECLARED_DEFAULT_CLAUDE_MODEL } from "./model-rules";

// Nango's `anthropic` provider template declares a REQUIRED `connection_config`
// field `version` and interpolates it into the proxy header
// `anthropic-version: ${connectionConfig.version}`. That header is also what its
// credential VERIFICATION request (`GET v1/models`) sends, so importing a
// connection without it makes Nango issue a request with an empty
// `anthropic-version` header — Anthropic rejects it and Nango fails the import
// with `connection_test_failed` ("The given credentials were found to be
// invalid"), even for a perfectly valid key. Every save through this connector's
// setup form therefore failed on a Nango carrying that template.
//
// Pin the stable Anthropic API version the platform targets and pass it as the
// connection config on import. Value must match the template's
// `^[0-9]{4}-[0-9]{2}-[0-9]{2}$` pattern; `2023-06-01` is Anthropic's current
// stable Messages API version (the same one the SDK sends by default).
export const ANTHROPIC_NANGO_API_VERSION = "2023-06-01";

// Shared extractor that accepts both the `{ apiKey: string }` object shape and
// the raw-string fallback shape that `getCredentials` can return, so the
// readback compare and the credential read are consistent across call sites.
function extractApiKey(credentials: unknown): string | null {
  if (credentials && typeof credentials === "object" && "apiKey" in credentials) {
    const candidate = (credentials as { apiKey: unknown }).apiKey;
    return typeof candidate === "string" ? candidate : null;
  }
  if (typeof credentials === "string") return credentials;
  return null;
}

// Re-export the host-deps registrar from the package index so the host binder
// imports it from `@cinatra-ai/anthropic-connector` (the index), not the `/deps`
// subpath — matching the gemini/apify deps-pattern connectors. (openai uses the
// `/deps` subpath only to avoid its index → skills → agents boot cycle; this index
// has no such cycle — `./deps` is a leaf — so the index import is safe + resolves in
// every context, including the packages/agents vitest where the bare `/deps` subpath
// of a `"type":"module"` package does not.)
export { registerAnthropicConnector } from "./deps";
export type { AnthropicConnectorDeps } from "./deps";

// Models this connector names to the host. The select of its setup page takes the key's
// own list, and the default comes from there as well (./latest-model).
//
// NOTE on the two Anthropic model lists: this connector UI list and
// `ALLOWED_MODEL_IDS.anthropic` in `packages/agents/src/llm-provider-policy.ts`
// are DISTINCT layers (connector model picker vs OAS-validator allow-list). The
// lists intentionally do not have to be identical, but any model selectable here
// must also be accepted by the policy validator when it is used in agent OAS.
// `claude-opus-4-7` is present in BOTH lists, so an admin selecting it here is
// also accepted by the policy validator.
export const CLAUDE_MODELS = [
  "claude-opus-4-7",
  "claude-opus-4",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

export type AnthropicAPISettings = {
  lastSavedAt?: string;
  defaultModel?: string;
  mcpMode?: "native" | "function-tools";
  promptCachingEnabled?: boolean;
};

export const anthropicAPIConnectionPackage: HostRequiredPackageDefinition = {
  packageId: "@cinatra-ai/anthropic-connector",
  name: "Anthropic API Connection",
  slug: "connector-anthropic",
  description: "API connection for Claude-powered LLM workflows.",
  // The connector setup route is the canonical settings route and unified
  // dispatch path.
  settingsHref: "/connectors/cinatra-ai/anthropic-connector/setup",
};

function readSettings() {
  // Keep stored API keys out of settings we write or return.
  const { apiKey: _apiKey, ...settings } = getAnthropicDeps().readConnectorConfigFromDatabase<
    AnthropicAPISettings & { apiKey?: unknown }
  >("anthropic", {});
  return settings;
}

function writeSettings(value: AnthropicAPISettings) {
  getAnthropicDeps().writeConnectorConfigToDatabase("anthropic", value);
}

export function getAnthropicAPISettings() {
  const settings = readSettings();

  return {
    lastSavedAt: settings.lastSavedAt,
  } satisfies AnthropicAPISettings;
}

/** The chosen model, else the declared default. Synchronous, so it cannot read the
 *  model list; a call takes its model from `resolveClaudeDefaultModel`. */
export function getDefaultClaudeModel(): string {
  return readSettings().defaultModel || DECLARED_DEFAULT_CLAUDE_MODEL;
}

/** Keeps the model a person chose, or ends the choice when none is given. */
export function saveDefaultClaudeModel(defaultModel: string | undefined) {
  writeSettings({ ...readSettings(), defaultModel });
}

/** The model a person chose; undefined when nobody has. */
export function getPersistedDefaultClaudeModel(): string | undefined {
  return readSettings().defaultModel;
}

/**
 * The EFFECTIVE MCP mode for an unset setting must match what the adapter
 * actually dispatches with (cinatra#2776 item 3(e)).
 *
 * `getConfiguredAnthropicConnection()` OMITS `mcpMode` when nothing is stored,
 * so `createAnthropicProviderAdapter` receives `undefined` and resolves its own
 * default — `"native"` (anthropic-adapter.ts). This reader used to report
 * `"function-tools"` for the same unset setting, so readiness/probe answered
 * for a mode the dispatch path never took: the native-skills probe refused
 * before egress ("this connection's MCP mode is function-tools") on a
 * connection that would in fact have issued a perfectly good native
 * `container.skills` request. Reporting `"native"` here makes the two agree.
 * An explicitly SAVED `"function-tools"` is still honoured verbatim.
 */
export function getMcpMode(): "native" | "function-tools" {
  const settings = readSettings();
  return settings.mcpMode ?? "native";
}

export function saveMcpMode(mode: "native" | "function-tools") {
  const current = readSettings();
  writeSettings({ ...current, mcpMode: mode });
}

export function getAnthropicPromptCachingEnabled(): boolean {
  const settings = readSettings();
  return settings.promptCachingEnabled ?? getAnthropicDeps().isAppDevelopmentMode();
}

export function saveAnthropicPromptCachingEnabled(enabled: boolean) {
  const current = readSettings();
  writeSettings({ ...current, promptCachingEnabled: enabled });
}

/** The connection the calls use. `forceRefresh` reads the key past the cache of the
 *  service that keeps it, so a key another person has just saved counts. */
export async function getConfiguredAnthropicConnection(opts?: { forceRefresh?: boolean }): Promise<{
  apiKey: string;
  defaultModel?: string;
  mcpMode?: "native" | "function-tools";
  promptCachingEnabled: boolean;
} | null> {
  const deps = getAnthropicDeps();
  const settings = readSettings();
  const storedMcpMode = settings.mcpMode;
  const storedDefaultModel = settings.defaultModel;
  const cachingEnabled = settings.promptCachingEnabled ?? deps.isAppDevelopmentMode();

  if (deps.nango.isConfigured()) {
    // Require a saved local Nango pointer BEFORE reading the credential. Without
    // this gate, a save that imported the credential but failed readback
    // verification (and therefore correctly skipped `saveConnectionRecord`)
    // would still leak an unverified credential via the deterministic
    // providerConfigKey/connectionId fallback. The pointer is the
    // "verified + committed" signal.
    const savedConnection = deps.nango.getPrimarySavedConnection("claude");
    if (savedConnection) {
      const credentials = await deps.nango.getCredentials(
        savedConnection.providerConfigKey,
        savedConnection.connectionId,
        opts,
      );
      const apiKey = extractApiKey(credentials);
      if (apiKey) {
        return {
          apiKey,
          ...(storedDefaultModel ? { defaultModel: storedDefaultModel } : {}),
          ...(storedMcpMode ? { mcpMode: storedMcpMode } : {}),
          promptCachingEnabled: cachingEnabled,
        };
      }
    }
  }

  return null;
}

export function isAnthropicConnectionReady(connection: { apiKey?: string } | null | undefined): boolean {
  return Boolean(connection?.apiKey);
}

export function getAnthropicAPIStatus() {
  const deps = getAnthropicDeps();
  const savedConnection = deps.nango.getPrimarySavedConnection("claude");

  if (savedConnection) {
    return {
      status: "connected" as const,
      detail: savedConnection.displayName
        ? `Connected as ${savedConnection.displayName}.`
        : "Anthropic is configured.",
    };
  }

  return {
    status: "not_connected" as const,
    detail: "Add an Anthropic API key to enable Claude-powered workflows.",
  };
}

/** An outcome told in our own words: the page can show its text. */
export class ConnectionChangeError extends Error {}

const changesKey = Symbol.for("@cinatra-ai/anthropic-connector:connection-changes");
type Changes = {
  end: Promise<void>;
  disconnects: number;
  // Failed clears must not cancel saves. Track the latest successful disconnect.
  removed: number;
  clearing: Set<Promise<void>>;
};

function connectionChanges(): Changes {
  const shared = globalThis as typeof globalThis & { [changesKey]?: Changes };
  return shared[changesKey] ??= {
    end: Promise.resolve(),
    disconnects: 0,
    removed: 0,
    clearing: new Set<Promise<void>>(),
  };
}

async function within(work: () => Promise<unknown>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(reject, ms);
      }),
    ]);
  } catch {
    throw new ConnectionChangeError(message);
  } finally {
    clearTimeout(timer);
  }
}

const removedMessage = "The Anthropic connection was removed meanwhile. Nothing was saved.";

export async function saveAnthropicAPISettings(input: {
  apiKey?: string;
}) {
  const deps = getAnthropicDeps();
  const trimmedInput = input.apiKey?.trim() ?? "";

  // "Leave blank to keep the currently saved key": a vaulted credential is
  // never reloaded into local settings, so a blank re-submit must no-op cleanly
  // when a saved Nango pointer exists rather than throw. With no saved pointer
  // and no typed key, there is nothing to keep — require one.
  if (!trimmedInput) {
    if (deps.nango.getPrimarySavedConnection("claude")) {
      return getAnthropicAPISettings();
    }
    throw new Error("Enter an Anthropic API key to continue.");
  }

  if (!deps.nango.isConfigured()) {
    throw new Error("Configure the connection service first so Anthropic API requests can authenticate.");
  }

  const changes = connectionChanges();
  const started = changes.disconnects;
  const previous = changes.end;
  const save = within(
    () => previous,
    30_000,
    "Another change to the Anthropic connection is still running. Nothing was changed. Try again.",
  ).then(() => saveKey(trimmedInput, changes, started));

  // A timed-out waiter must neither run later nor release its predecessor.
  changes.end = Promise.allSettled([previous, save]).then(() => {});
  return save;
}

async function saveKey(trimmedInput: string, changes: Changes, started: number) {
  while (changes.clearing.size) await Promise.allSettled(changes.clearing);
  if (changes.removed > started) throw new ConnectionChangeError(removedMessage);

  const deps = getAnthropicDeps();
  const providerConfigKey = deps.nango.providerConfigKeys.claude;
  const connectionId = deps.nango.connectionIds.claude;

  await deps.nango.ensureIntegration({
    provider: "anthropic",
    providerConfigKey,
    displayName: "Cinatra Anthropic",
  });

  // Omit connectorKey so import cannot publish the pointer before verification.
  await deps.nango.importConnection({
    providerConfigKey,
    connectionId,
    credentials: { type: "API_KEY", apiKey: trimmedInput },
    // REQUIRED by Nango's `anthropic` template (see
    // ANTHROPIC_NANGO_API_VERSION): without it the import's own credential
    // verification sends an empty `anthropic-version` header and Nango rejects
    // a valid key with `connection_test_failed`.
    connectionConfig: { version: ANTHROPIC_NANGO_API_VERSION },
  });

  if (changes.removed > started) throw new ConnectionChangeError(removedMessage);
  let readbackKey: string | null = null;
  try {
    const readback = await deps.nango.getCredentials(providerConfigKey, connectionId, {
      forceRefresh: true,
    });
    readbackKey = extractApiKey(readback);
  } catch {
    readbackKey = null;
  }

  if (readbackKey !== trimmedInput) {
    await Promise.allSettled([
      Promise.resolve().then(() => deps.nango.deleteConnection(providerConfigKey, connectionId)),
      Promise.resolve().then(() => deps.nango.clearConnectionRecords("claude")),
    ]);
    throw new Error(
      "Nango credential verification failed: the readback value did not match the saved credential.",
    );
  }

  while (changes.clearing.size) await Promise.allSettled(changes.clearing);
  if (changes.removed > started) throw new ConnectionChangeError(removedMessage);
  await deps.nango.saveConnectionRecord(
    "claude",
    { connectionId, providerConfigKey, metadata: {} },
    { multiple: false },
  );

  while (changes.clearing.size) await Promise.allSettled(changes.clearing);
  if (changes.removed > started) {
    await deps.nango.clearConnectionRecords("claude");
    throw new ConnectionChangeError(removedMessage);
  }

  const nextSettings: AnthropicAPISettings = {
    ...readSettings(),
    lastSavedAt: new Date().toISOString(),
  };
  writeSettings(nextSettings);
  return nextSettings;
}

export async function clearAnthropicAPISettings() {
  const deps = getAnthropicDeps();
  const savedConnection = deps.nango.getPrimarySavedConnection("claude");

  const changes = connectionChanges();
  const number = ++changes.disconnects;
  const previous = changes.end;
  const deadline = Date.now() + 5_000;
  const failure = "The Anthropic connection could not be removed. Try again.";
  const warning = "Anthropic is disconnected here. The copy of the key at the connection service may still exist.";

  let settingsLeft = false;
  async function clearLocal() {
    await within(() => deps.nango.clearConnectionRecords("claude"), 5_000, failure);
    changes.removed = Math.max(changes.removed, number);
    try {
      writeSettings({});
    } catch {
      // The copy is still deleted: a second try no longer knows its id.
      settingsLeft = true;
    }
  }

  // Reserve the deletion before another save can get ahead of the local clear.
  const local = clearLocal();
  changes.clearing.add(local);
  const deletion = local.then(async () => {
    await previous;
    const { providerConfigKeys, connectionIds } = deps.nango;
    // The pointer can name another connection than a save that was running.
    for (const id of new Set([savedConnection?.connectionId ?? connectionIds.claude, connectionIds.claude])) {
      await deps.nango.deleteConnection(savedConnection?.providerConfigKey ?? providerConfigKeys.claude, id);
    }
  });
  changes.end = Promise.allSettled([previous, deletion]).then(() => {});

  try {
    await local;
  } finally {
    changes.clearing.delete(local);
  }
  await within(() => deletion, Math.max(0, deadline - Date.now()), warning);
  if (settingsLeft) throw new ConnectionChangeError(failure);
}

// ---------------------------------------------------------------------------
// Skills tab (cinatra-ai/cinatra#44 — Epic connector-setup-tabs S3b).
//
// The `anthropic-skill-sync-enabled` opt-in + its ZDR advisory move here from
// core's `_default-llm-select.tsx` / `campaigns/actions.ts`, per cinatra#1104
// (S3a — a sibling migration moving the read/write out of core into the
// `anthropicSkillConfig` host capability, see deps.ts). #1104 is in progress
// as of this writing, so every function below degrades GRACEFULLY when
// `anthropicSkillConfig` is absent (an older host) rather than throwing —
// the Skills tab still renders; only the round-trip persistence is gated.
// ---------------------------------------------------------------------------

/** Whether the host exposes the Skills-setting capability yet (drives the
 *  Skills tab's `skillsCapabilityReady` advisory probe — see register.ts). */
export function getAnthropicSkillSyncCapabilityReady(): boolean {
  return getAnthropicDeps().anthropicSkillConfig != null;
}

/**
 * The persisted skill-upload opt-in. Returns `false` (the safe, DEFAULT-OFF
 * value — mirrors `readAnthropicSkillSyncEnabledFromDatabase`'s fail-closed
 * stance) when the host capability is absent, exactly like every other
 * "not yet configured" state this connector already resolves to a safe
 * default.
 */
export function getAnthropicSkillSyncEnabled(): boolean {
  return getAnthropicDeps().anthropicSkillConfig?.read() ?? false;
}

export type SaveAnthropicSkillSyncResult = { ok: true } | { ok: false; reason: "unavailable" };

/**
 * Persist the skill-upload opt-in through the host capability. ALWAYS applies
 * the submitted value verbatim — this DELIBERATELY does NOT mirror
 * `saveConnection`'s "keep-persisted no-loss" guard for `defaultModel`
 * (codex convergence, round 1: that guard, ported here unchanged, made the
 * toggle "effectively enable-only" — a submitted `false` over a persisted
 * `true` was always treated as an un-prepopulated resubmit and silently
 * skipped, so an admin could turn upload ON but never OFF again via this UI).
 * Two things make dropping the guard the right call for THIS field, unlike
 * `defaultModel`:
 *   1. `defaultModel` is co-submitted on the SHARED "Save connection" button
 *      alongside `apiKey`, so a save the admin intended only for the API key
 *      must not also silently apply the declared-default model. `skillSyncEnabled`
 *      has its OWN dedicated "Save Skills settings" button that submits
 *      nothing else meaningful — every invocation IS a deliberate Skills-tab
 *      save, so there is no "unrelated save" case to protect against.
 *   2. This is a data-residency-sensitive opt-in (uploads leave the instance
 *      to a non-ZDR-eligible third party). Where `initialValues` isn't
 *      threaded into schema-config forms yet (so the toggle always renders
 *      its declared-off default rather than the true persisted value — a
 *      real, separate, tracked limitation), the SAFE failure direction is
 *      toward OFF, not toward silently preserving an already-enabled upload
 *      that the admin can no longer see or turn off.
 * The residual rough edge — visiting the Skills tab and clicking Save without
 * touching the toggle silently disables an existing opt-in — is bounded (it
 * requires deliberately opening this tab and clicking its own Save button)
 * and fails toward less data exposure; it resolves once the host threads real
 * initialValues and the toggle reflects the true persisted state on load.
 *
 * Fail-graceful: returns `{ ok: false, reason: "unavailable" }` (never throws,
 * writes nothing) when the host capability is absent — cinatra-ai/cinatra#1104
 * has not landed yet. The caller (register.ts's `saveSkills` action) maps this
 * to the `skillsUnavailable` banner variant.
 */
export async function saveAnthropicSkillSyncEnabled(submitted: boolean): Promise<SaveAnthropicSkillSyncResult> {
  const cap = getAnthropicDeps().anthropicSkillConfig;
  if (!cap) return { ok: false, reason: "unavailable" };
  await cap.write(submitted);
  return { ok: true };
}
