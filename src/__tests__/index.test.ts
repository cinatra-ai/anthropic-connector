import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getConfiguredAnthropicConnection,
  saveAnthropicAPISettings,
  saveDefaultClaudeModel,
  saveMcpMode,
  saveAnthropicPromptCachingEnabled,
  clearAnthropicAPISettings,
  getAnthropicAPIStatus,
  getAnthropicAPISettings,
  getAnthropicSkillSyncCapabilityReady,
  getAnthropicSkillSyncEnabled,
  saveAnthropicSkillSyncEnabled,
  ANTHROPIC_NANGO_API_VERSION,
} from "../index";
import {
  registerAnthropicConnector,
  _resetAnthropicDepsForTests,
  type AnthropicConnectorDeps,
  type HostAnthropicSkillConfigShape,
} from "../deps";

const PCK = "cinatra-claude";
const CID = "workspace";

type SavedConn = { providerConfigKey: string; connectionId: string; displayName?: string } | null;

function makeDeps(opts: {
  configured?: boolean;
  savedConnection?: SavedConn;
  credentials?: unknown; // what getCredentials returns (readback + read)
  dbRow?: { apiKey?: string } | null; // legacy anthropic_connection fallback row
  settings?: Record<string, unknown>; // the connector_config "anthropic" row
  deleteConnectionImpl?: () => Promise<unknown>;
  // cinatra-ai/cinatra#1104 (S3a, in progress). Omit for a default WORKING fake
  // (persisted false); pass `null` to simulate a host that predates #1104 (the
  // fail-graceful path every Skills-tab function must degrade through).
  skillConfig?: HostAnthropicSkillConfigShape | null;
}) {
  const store: Record<string, unknown> = {
    anthropic: opts.settings ?? {},
    anthropic_connection: opts.dbRow ?? null,
  };
  let savedConnection: SavedConn = opts.savedConnection ?? null;

  const nango = {
    isConfigured: vi.fn(() => opts.configured ?? true),
    getStatus: vi.fn(() => ({ status: "connected" as const, detail: "" })),
    getFrontendConfig: vi.fn(() => ({})),
    getPrimarySavedConnection: vi.fn((_key: "claude") => savedConnection),
    getCredentials: vi.fn(async (_pck: string, _cid: string, _opts?: { forceRefresh?: boolean }) =>
      opts.credentials ?? null,
    ),
    saveConnectionRecord: vi.fn(
      async (_key: "claude", record: { connectionId: string; providerConfigKey: string }) => {
        savedConnection = { providerConfigKey: record.providerConfigKey, connectionId: record.connectionId };
      },
    ),
    ensureIntegration: vi.fn(async () => ({})),
    importConnection: vi.fn(async (_input: Record<string, unknown>) => ({})),
    deleteConnection: vi.fn(opts.deleteConnectionImpl ?? (async () => ({}))),
    deleteConnectionStrict: vi.fn(opts.deleteConnectionImpl ?? (async () => ({}))),
    clearConnectionRecords: vi.fn(async (_key: "claude") => {
      savedConnection = null;
    }),
    providerConfigKeys: { claude: PCK },
    connectionIds: { claude: CID },
  };

  // Default WORKING fake (persisted false) unless the test passes its own
  // fake or explicit `null` (pre-#1104 host simulation).
  const skillConfig: HostAnthropicSkillConfigShape | null =
    opts.skillConfig !== undefined ? opts.skillConfig : { read: vi.fn(() => false), write: vi.fn() };

  const deps = {
    readConnectorConfigFromDatabase: <T>(connectorId: string, fallback: T): T =>
      (connectorId in store ? (store[connectorId] as T) : fallback) ?? fallback,
    writeConnectorConfigToDatabase: vi.fn((connectorId: string, value: unknown) => {
      store[connectorId] = value;
    }),
    deleteConnectorConfigFromDatabase: vi.fn((connectorId: string) => {
      delete store[connectorId];
    }),
    readAnthropicConnectionFromDatabase: vi.fn(
      () => (store.anthropic_connection ?? null) as { apiKey?: string } | null,
    ),
    isAppDevelopmentMode: vi.fn(() => false),
    nango,
    anthropicSkillConfig: skillConfig,
  } as unknown as AnthropicConnectorDeps;

  registerAnthropicConnector(deps);
  return { deps, nango, store, skillConfig };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetAnthropicDepsForTests();
});
afterEach(() => {
  _resetAnthropicDepsForTests();
});

describe("getConfiguredAnthropicConnection — pointer-gated read (finding 1)", () => {
  it("returns null when Nango is configured but there is NO saved pointer and no DB fallback — and never reads a credential", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: null,
      // A credential is present at the deterministic keys, but with no pointer
      // it must NOT be read/returned (the removed deterministic fallback).
      credentials: { apiKey: "sk-must-not-read" },
      dbRow: null,
    });
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
    expect(nango.getCredentials).not.toHaveBeenCalled();
  });

  it("reads the credential ONLY through the saved pointer's keys", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: "pck-1", connectionId: "cid-1" },
      credentials: { apiKey: "sk-ant-live" },
    });
    await expect(getConfiguredAnthropicConnection()).resolves.toMatchObject({ apiKey: "sk-ant-live" });
    expect(nango.getCredentials).toHaveBeenCalledWith("pck-1", "cid-1", undefined);
  });

  it("ignores the legacy DB row when there is no Nango pointer", async () => {
    makeDeps({ configured: true, savedConnection: null, dbRow: { apiKey: "sk-legacy" } });
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
  });
});

describe("settings with a stored API key", () => {
  const preferences = { defaultModel: "model-a", mcpMode: "native", promptCachingEnabled: false };
  const settings = Object.freeze({ ...preferences, apiKey: "sk-old" });

  it("keeps the old key out of the verified save and its return value", async () => {
    const { store } = makeDeps({ settings, credentials: { apiKey: "sk-new" } });
    const result = await saveAnthropicAPISettings({ apiKey: "sk-new" });

    for (const value of [store.anthropic, result]) {
      expect(value).toStrictEqual({ ...preferences, lastSavedAt: expect.any(String) });
      expect(JSON.stringify(value)).not.toContain(settings.apiKey);
    }
  });

  it.each([
    ["default model", () => saveDefaultClaudeModel("model-b"), { defaultModel: "model-b" }],
    ["MCP mode", () => saveMcpMode("function-tools"), { mcpMode: "function-tools" }],
    ["prompt caching", () => saveAnthropicPromptCachingEnabled(true), { promptCachingEnabled: true }],
  ] as const)("keeps the old key out of the %s write", (_, save, change) => {
    const { store } = makeDeps({ settings });
    save();

    expect(store.anthropic).toStrictEqual({ ...preferences, ...change });
    expect(JSON.stringify(store.anthropic)).not.toContain(settings.apiKey);
  });
});

describe("saveAnthropicAPISettings — verify-before-persist (finding 1)", () => {
  it("imports WITHOUT connectorKey, verifies the readback, THEN saves the pointer and writes only its own settings", async () => {
    const { nango, store } = makeDeps({
      configured: true,
      savedConnection: null,
      credentials: { apiKey: "sk-new" },
      settings: { mcpMode: "native", promptCachingEnabled: false },
      dbRow: { apiKey: "sk-legacy" },
    });
    await saveAnthropicAPISettings({ apiKey: "  sk-new  " });

    expect(nango.importConnection).toHaveBeenCalledTimes(1);
    const importArg = nango.importConnection.mock.calls[0][0];
    expect("connectorKey" in importArg).toBe(false);
    expect(importArg.credentials).toEqual({ type: "API_KEY", apiKey: "sk-new" });
    // Nango's `anthropic` template REQUIRES connection_config.version — it is
    // interpolated into the `anthropic-version` header the import's own
    // credential verification sends. Omitting it makes Nango reject a VALID key
    // with `connection_test_failed`, so the save path must always pass it.
    expect(importArg.connectionConfig).toEqual({ version: ANTHROPIC_NANGO_API_VERSION });
    expect(ANTHROPIC_NANGO_API_VERSION).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);

    expect(nango.getCredentials).toHaveBeenCalledWith(PCK, CID, { forceRefresh: true });
    expect(nango.saveConnectionRecord).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ connectionId: CID, providerConfigKey: PCK }),
      { multiple: false },
    );
    // Pointer commit happens strictly AFTER the import + readback.
    expect(nango.saveConnectionRecord.mock.invocationCallOrder[0]).toBeGreaterThan(
      nango.importConnection.mock.invocationCallOrder[0],
    );
    expect(nango.saveConnectionRecord.mock.invocationCallOrder[0]).toBeGreaterThan(
      nango.getCredentials.mock.invocationCallOrder[0],
    );
    expect(store).toStrictEqual({
      anthropic: { mcpMode: "native", promptCachingEnabled: false, lastSavedAt: expect.any(String) },
      anthropic_connection: { apiKey: "sk-legacy" },
    });
  });

  it("THROWS on a readback mismatch, rolls back (deletes the credential + drops the pointer), and does NOT save a pointer; the message carries no token", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: null,
      credentials: { apiKey: "sk-DIFFERENT" },
    });
    await expect(saveAnthropicAPISettings({ apiKey: "sk-new" })).rejects.toThrow(/verification failed/i);
    expect(nango.saveConnectionRecord).not.toHaveBeenCalled();
    expect(nango.deleteConnection).toHaveBeenCalledWith(PCK, CID);
    expect(nango.clearConnectionRecords).toHaveBeenCalledWith("claude");
    // No usable credential is reachable: no pointer was committed.
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
  });

  it("treats a readback READ ERROR (not just a mismatch) as unverified and rolls back fail-closed", async () => {
    const { nango } = makeDeps({ configured: true, savedConnection: null });
    nango.getCredentials.mockRejectedValueOnce(new Error("nango read blip"));
    await expect(saveAnthropicAPISettings({ apiKey: "sk-new" })).rejects.toThrow(/verification failed/i);
    expect(nango.saveConnectionRecord).not.toHaveBeenCalled();
    expect(nango.deleteConnection).toHaveBeenCalledWith(PCK, CID);
    expect(nango.clearConnectionRecords).toHaveBeenCalledWith("claude");
  });

  it("on a ROTATION (existing pointer) with a readback mismatch, deletes the mutated credential AND drops the stale pointer so it is NOT reachable", async () => {
    const { nango } = makeDeps({
      configured: true,
      // A prior verified pointer already references the deterministic location
      // whose credential the import just mutated.
      savedConnection: { providerConfigKey: PCK, connectionId: CID },
      credentials: { apiKey: "sk-rotated-unverified" }, // readback != trimmed input
    });
    await expect(saveAnthropicAPISettings({ apiKey: "sk-new" })).rejects.toThrow(/verification failed/i);
    expect(nango.saveConnectionRecord).not.toHaveBeenCalled();
    expect(nango.deleteConnection).toHaveBeenCalledWith(PCK, CID);
    expect(nango.clearConnectionRecords).toHaveBeenCalledWith("claude");
    // The mutated credential + stale pointer are gone → the pointer-gated read
    // cannot reach the unverified credential (fail-closed rotation).
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
  });

  it("still drops the pointer when the credential DELETE fails (fail-closed across a cleanup failure)", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: PCK, connectionId: CID },
      credentials: { apiKey: "sk-rotated-unverified" },
    });
    nango.deleteConnection.mockRejectedValueOnce(new Error("nango delete failed"));
    await expect(saveAnthropicAPISettings({ apiKey: "sk-new" })).rejects.toThrow(/verification failed/i);
    // deleteConnection rejected, but clearConnectionRecords was STILL attempted
    // (allSettled), so the stale pointer is dropped and the credential is
    // unreachable via the pointer-gated read.
    expect(nango.deleteConnection).toHaveBeenCalledWith(PCK, CID);
    expect(nango.clearConnectionRecords).toHaveBeenCalledWith("claude");
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
  });

  it("no-ops on a blank re-submit when a saved pointer exists (leave-blank-to-keep)", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: PCK, connectionId: CID },
    });
    await expect(saveAnthropicAPISettings({ apiKey: "   " })).resolves.toBeDefined();
    expect(nango.importConnection).not.toHaveBeenCalled();
  });

  it("throws on a blank submit when there is no saved pointer to keep", async () => {
    makeDeps({ configured: true, savedConnection: null });
    await expect(saveAnthropicAPISettings({})).rejects.toThrow(/Enter an Anthropic API key/i);
  });
});

describe("clearAnthropicAPISettings — full disconnect (finding 2)", () => {
  it("clears only its own settings and the Nango connection and records", async () => {
    const { nango, store } = makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: PCK, connectionId: CID },
      settings: { mcpMode: "native" },
      dbRow: { apiKey: "sk-legacy" },
    });
    await clearAnthropicAPISettings();
    expect(store).toStrictEqual({ anthropic: {}, anthropic_connection: { apiKey: "sk-legacy" } });
    expect(nango.deleteConnectionStrict).toHaveBeenCalledWith(PCK, CID);
    expect(nango.clearConnectionRecords).toHaveBeenCalledWith("claude");
    // After clear, nothing resolves the credential anymore.
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
  });

  it("clears only its own settings even when the Nango deletion fails", async () => {
    const { store } = makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: PCK, connectionId: CID },
      settings: { mcpMode: "native" },
      dbRow: { apiKey: "sk-legacy" },
      deleteConnectionImpl: async () => {
        throw new Error("nango down");
      },
    });
    await expect(clearAnthropicAPISettings()).rejects.toThrow(/^Anthropic is disconnected here\./);
    expect(store).toStrictEqual({ anthropic: {}, anthropic_connection: { apiKey: "sk-legacy" } });
  });
});

describe("getAnthropicAPIStatus", () => {
  it("connected via the saved Nango pointer", () => {
    makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: PCK, connectionId: CID, displayName: "acct" },
    });
    const s = getAnthropicAPIStatus();
    expect(s.status).toBe("connected");
    expect(s.detail).toContain("acct");
  });

  it("ignores the legacy row when there is no saved connection", () => {
    makeDeps({ configured: true, savedConnection: null, dbRow: { apiKey: "sk-legacy" } });
    expect(getAnthropicAPIStatus().status).toBe("not_connected");
  });

  it("ignores a key in the settings row", () => {
    makeDeps({ settings: { apiKey: "fake", lastSavedAt: "then" } });
    expect(getAnthropicAPISettings()).toStrictEqual({ lastSavedAt: "then" });
    expect(getAnthropicAPIStatus().status).toBe("not_connected");
  });

  it("not_connected when neither a pointer nor a legacy row exists", () => {
    makeDeps({ configured: true, savedConnection: null, dbRow: null });
    expect(getAnthropicAPIStatus().status).toBe("not_connected");
  });
});

describe("Skills tab — anthropicSkillConfig capability (cinatra-ai/cinatra#44, pending #1104)", () => {
  it("getAnthropicSkillSyncCapabilityReady is true when the host exposes the capability, false when it predates #1104", () => {
    makeDeps({ configured: true, skillConfig: { read: vi.fn(() => false), write: vi.fn() } });
    expect(getAnthropicSkillSyncCapabilityReady()).toBe(true);

    makeDeps({ configured: true, skillConfig: null });
    expect(getAnthropicSkillSyncCapabilityReady()).toBe(false);
  });

  it("getAnthropicSkillSyncEnabled reads through the capability, defaulting to the SAFE off value when absent", () => {
    makeDeps({ configured: true, skillConfig: { read: vi.fn(() => true), write: vi.fn() } });
    expect(getAnthropicSkillSyncEnabled()).toBe(true);

    makeDeps({ configured: true, skillConfig: null });
    expect(getAnthropicSkillSyncEnabled()).toBe(false);
  });

  it('saveAnthropicSkillSyncEnabled returns {ok:false,reason:"unavailable"} and writes NOTHING when the host predates #1104 (fail-graceful)', async () => {
    makeDeps({ configured: true, skillConfig: null });
    await expect(saveAnthropicSkillSyncEnabled(true)).resolves.toEqual({ ok: false, reason: "unavailable" });
  });

  it("saveAnthropicSkillSyncEnabled ALWAYS applies an explicit true (unambiguous — the declared default is false)", async () => {
    const write = vi.fn();
    makeDeps({ configured: true, skillConfig: { read: vi.fn(() => false), write } });
    await expect(saveAnthropicSkillSyncEnabled(true)).resolves.toEqual({ ok: true });
    expect(write).toHaveBeenCalledWith(true);
  });

  it("saveAnthropicSkillSyncEnabled applies an explicit false when the persisted value is ALREADY false (no-op write, but not skipped)", async () => {
    const write = vi.fn();
    makeDeps({ configured: true, skillConfig: { read: vi.fn(() => false), write } });
    await expect(saveAnthropicSkillSyncEnabled(false)).resolves.toEqual({ ok: true });
    expect(write).toHaveBeenCalledWith(false);
  });

  it("saveAnthropicSkillSyncEnabled ALWAYS applies an explicit false, even over a persisted true (codex round-1: this must NOT mirror defaultModel's no-loss guard, or the toggle becomes enable-only and can never be turned back off)", async () => {
    const write = vi.fn();
    makeDeps({ configured: true, skillConfig: { read: vi.fn(() => true), write } });
    await expect(saveAnthropicSkillSyncEnabled(false)).resolves.toEqual({ ok: true });
    expect(write).toHaveBeenCalledWith(false);
  });

  it("saveAnthropicSkillSyncEnabled NEVER reads the persisted value before writing (no no-loss comparison — read() and write() are independent)", async () => {
    const read = vi.fn(() => true);
    const write = vi.fn();
    makeDeps({ configured: true, skillConfig: { read, write } });
    await saveAnthropicSkillSyncEnabled(false);
    expect(read).not.toHaveBeenCalled();
  });
});
