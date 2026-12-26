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
  deleteConnectionImpl?: (provider: string, id: string) => Promise<unknown>;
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
    expect(nango.deleteConnection).toHaveBeenCalledWith(PCK, CID);
    expect(nango.clearConnectionRecords).toHaveBeenCalledWith("claude");
    // After clear, nothing resolves the credential anymore.
    await expect(getConfiguredAnthropicConnection()).resolves.toBeNull();
  });
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

const pair = (provider: unknown, id: unknown) => JSON.stringify([provider, id]);
const current = pair(PCK, CID);

function makeService(pause?: string, savedConnection = { providerConfigKey: PCK, connectionId: CID }) {
  const { wait, release } = gate();
  const keys = new Map([[pair(savedConnection.providerConfigKey, savedConnection.connectionId), "old"]]);
  const { nango, store } = makeDeps({
    savedConnection,
    settings: { mcpMode: "native" },
    dbRow: { apiKey: "legacy" },
    deleteConnectionImpl: async (provider, id) => {
      if (pause === "delete") await wait;
      keys.delete(pair(provider, id));
    },
  });
  nango.importConnection.mockImplementation(async ({ providerConfigKey, connectionId, credentials }) => {
    if (pause === "import") await wait;
    keys.set(pair(providerConfigKey, connectionId), (credentials as { apiKey: string }).apiKey);
    return {};
  });
  nango.getCredentials.mockImplementation(async (provider, id, opts) => {
    const apiKey = keys.get(pair(provider, id));
    if (pause === "readback" && opts?.forceRefresh) await wait;
    return { apiKey };
  });
  if (pause === "clear") {
    const clear = nango.clearConnectionRecords.getMockImplementation()!;
    nango.clearConnectionRecords.mockImplementationOnce(async (key) => {
      await wait;
      return clear(key);
    });
  }
  if (pause === "pointer") {
    const write = nango.saveConnectionRecord.getMockImplementation()!;
    nango.saveConnectionRecord.mockImplementationOnce(async (key, record) => {
      await wait;
      return write(key, record);
    });
  }
  return { keys, nango, store, release };
}

describe("changes to the shared Anthropic connection", () => {
  const warning = "Anthropic is disconnected here. The copy of the key at the connection service may still exist.";
  const removed = "The Anthropic connection was removed meanwhile. Nothing was saved.";
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const save = (apiKey: string) => saveAnthropicAPISettings({ apiKey });
  const read = async () => (await getConfiguredAnthropicConnection())?.apiKey;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(globalThis, Symbol.for("@cinatra-ai/anthropic-connector:connection-changes"));
  });

  it.each(["late", "rejected", "pending"])("disconnects locally when deletion is %s", async (mode) => {
    const { keys, nango, store, release } = makeService("delete");
    if (mode === "rejected") nango.deleteConnection.mockRejectedValueOnce(new Error("service quoted old"));
    const result = clearAnthropicAPISettings().catch((error: Error) => error.message);
    await tick();
    expect(await read()).toBeUndefined();
    expect(store).toStrictEqual({ anthropic: {}, anthropic_connection: { apiKey: "legacy" } });
    await tick(5_000);
    expect(await result).toBe(warning);
    expect(keys.get(current)).toBe("old");
    if (mode === "late") {
      release();
      await tick();
      expect(keys.has(current)).toBe(false);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for a late deletion before saving a replacement", async () => {
    const { keys, nango, release } = makeService("delete");
    const result = clearAnthropicAPISettings().catch((error: Error) => error.message);
    await tick(5_000);
    expect(await read()).toBeUndefined();
    expect(await result).toBe(warning);
    const replacement = save("new");
    await tick();
    expect(nango.ensureIntegration).not.toHaveBeenCalled();
    release();
    await replacement;
    expect(keys.get(current)).toBe("new");
    expect(await read()).toBe("new");
  });

  it("keeps local state when the pointer clear rejects", async () => {
    const { nango, store } = makeService();
    nango.clearConnectionRecords.mockRejectedValueOnce(new Error("old"));
    const result = clearAnthropicAPISettings().catch((error: Error) => error.message);
    await tick();
    expect(nango.deleteConnection).not.toHaveBeenCalled();
    expect(await result).toBe("The Anthropic connection could not be removed. Try again.");
    expect(await read()).toBe("old");
    expect(store).toStrictEqual({ anthropic: { mcpMode: "native" }, anthropic_connection: { apiKey: "legacy" } });
  });

  it("keeps a replacement behind a pointer clear longer than five seconds", async () => {
    const { keys, nango, store, release } = makeService("clear");
    let settled = false;
    const disconnect = clearAnthropicAPISettings().catch((error: Error) => error.message)
      .finally(() => { settled = true; });
    const replacement = save("new");
    await tick(5_001);
    expect(settled).toBe(false);
    expect(nango.deleteConnection).not.toHaveBeenCalled();
    expect(nango.importConnection).not.toHaveBeenCalled();
    expect(await read()).toBe("old");
    expect(store).toStrictEqual({ anthropic: { mcpMode: "native" }, anthropic_connection: { apiKey: "legacy" } });
    release();
    expect(await disconnect).toBe(warning);
    await replacement;
    expect(nango.getPrimarySavedConnection("claude")).toMatchObject({ providerConfigKey: PCK, connectionId: CID });
    expect(keys.get(current)).toBe("new");
    expect(await read()).toBe("new");
  });

  it.each([false, true])("deletes only the saved and current pairs (first deletion fails: %s)", async (fails) => {
    const saved = { providerConfigKey: "former", connectionId: "previous" };
    const { keys, nango, release } = makeService("import", saved);
    const unrelated = pair("former", CID);
    keys.set(unrelated, "unrelated");
    if (fails) nango.deleteConnection.mockRejectedValueOnce(new Error("failed"));
    const pending = save("new").catch((error: Error) => error.message);
    await tick(0);
    const disconnect = clearAnthropicAPISettings().catch((error: Error) => error.message);
    await tick(0);
    release();
    expect(await pending).toBe(removed);
    expect(await disconnect).toBe(fails ? warning : undefined);
    expect(nango.getPrimarySavedConnection("claude")).toBeNull();
    expect(await read()).toBeUndefined();
    expect(keys.has(current)).toBe(false);
    expect(keys.get(pair("former", "previous"))).toBe(fails ? "old" : undefined);
    expect(keys.get(unrelated)).toBe("unrelated");
  });

  it.each([false, true])("clears a restored pointer before deletion (second clear fails: %s)", async (fails) => {
    const { keys, nango, release } = makeService("pointer");
    const pending = save("new").catch((error: Error) => error.message);
    await tick(0);
    const disconnect = clearAnthropicAPISettings().catch((error: Error) => error.message);
    await tick(0);
    expect(nango.getPrimarySavedConnection("claude")).toBeNull();
    if (fails) nango.clearConnectionRecords.mockRejectedValueOnce(new Error("failed"));
    release();
    expect(await disconnect).toBe(fails ? "The Anthropic connection could not be removed. Try again." : undefined);
    expect(await pending).toBe(removed);
    expect(nango.clearConnectionRecords).toHaveBeenCalledTimes(2);
    expect(nango.deleteConnection).toHaveBeenCalledTimes(fails ? 0 : 1);
    if (fails) expect(nango.getPrimarySavedConnection("claude")).toMatchObject({ providerConfigKey: PCK, connectionId: CID });
    else expect(nango.getPrimarySavedConnection("claude")).toBeNull();
    expect(keys.get(current)).toBe(fails ? "new" : undefined);
    expect(await read()).toBe(fails ? "new" : undefined);
  });

  it("deletes the copy also when the settings cannot be cleared", async () => {
    const { keys, store } = makeService();
    Object.freeze(store);
    await expect(clearAnthropicAPISettings()).rejects.toThrow("The Anthropic connection could not be removed. Try again.");
    expect(keys.size).toBe(0);
    expect(await read()).toBeUndefined();
  });

  it("commits two concurrent saves in order", async () => {
    const { keys, nango, store, release } = makeService("import");
    const first = save("first");
    const second = save("second");
    await tick();
    expect(nango.ensureIntegration).toHaveBeenCalledTimes(1);
    release();
    await first;
    const committed = await second;
    expect(store.anthropic).toBe(committed);
    expect(nango.saveConnectionRecord).toHaveBeenCalledTimes(2);
    expect(keys.get(current)).toBe("second");
    expect(await read()).toBe("second");
  });

  it("never runs an expired save when the earlier import finally finishes", async () => {
    const { nango, release } = makeService("import");
    const first = save("first");
    const second = save("expired").catch((error: Error) => error.message);
    await tick(29_999);
    expect(nango.importConnection).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(await second).toBe("Another change to the Anthropic connection is still running. Nothing was changed. Try again.");
    release();
    await first;
    await tick();
    expect(nango.ensureIntegration).toHaveBeenCalledTimes(1);
    expect(await read()).toBe("first");
  });

  it("expires a waiting save without releasing a stuck import or blocking local disconnect", async () => {
    const { nango, keys, release } = makeService("import");
    const first = save("first").catch((error: Error) => error.message);
    await tick();
    await save("  ");
    const second = save("second").catch((error: Error) => error.message);
    await tick(30_000);
    expect(nango.importConnection).toHaveBeenCalledTimes(1);
    expect(await second).toBe("Another change to the Anthropic connection is still running. Nothing was changed. Try again.");
    const disconnect = clearAnthropicAPISettings().catch((error: Error) => error.message);
    await tick();
    expect(await read()).toBeUndefined();
    await tick(5_000);
    expect(await disconnect).toBe(warning);
    expect(nango.deleteConnection).not.toHaveBeenCalled();
    release();
    await tick();
    expect(await first).toBe(removed);
    expect(nango.ensureIntegration).toHaveBeenCalledTimes(1);
    expect(keys.has(current)).toBe(false);
  });

  it.each(["import", "readback", "pointer"])("disconnects during %s", async (phase) => {
    const { nango, keys, store, release } = makeService(phase);
    const first = save("new").catch((error: Error) => error.message);
    await tick();
    const waiting = save("waiting").catch((error: Error) => error.message);
    const disconnect = clearAnthropicAPISettings();
    await tick();
    expect(await read()).toBeUndefined();
    expect(nango.deleteConnection).not.toHaveBeenCalled();
    release();
    await disconnect;
    expect(await first).toBe(removed);
    expect(await waiting).toBe(removed);
    expect(nango.importConnection).toHaveBeenCalledTimes(1);
    expect(nango.getPrimarySavedConnection("claude")).toBeNull();
    expect(store).toStrictEqual({ anthropic: {}, anthropic_connection: { apiKey: "legacy" } });
    expect(keys.has(current)).toBe(false);
    expect(await read()).toBeUndefined();
  });

  it("removes the replaced key and pointer on a readback mismatch", async () => {
    const { nango, keys, release } = makeService("delete");
    expect(await read()).toBe("old");
    nango.getCredentials.mockResolvedValueOnce({ apiKey: "wrong" });
    const rollback = expect(save("new")).rejects.toThrow(/verification failed/i);
    await tick();
    expect(keys.get(current)).toBe("new");
    expect(nango.getPrimarySavedConnection("claude")).toBeNull();
    expect(await read()).toBeUndefined();

    const next = gate();
    nango.ensureIntegration.mockImplementationOnce(async () => {
      await next.wait;
      return {};
    });
    const replacement = save("replacement");
    await tick();
    expect(nango.ensureIntegration).toHaveBeenCalledTimes(1);
    release();
    await rollback;
    expect(keys.has(current)).toBe(false);
    expect(await read()).toBeUndefined();
    next.release();
    await replacement;
    expect(await read()).toBe("replacement");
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
