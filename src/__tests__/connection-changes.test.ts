import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAnthropicAPISettings as disconnect,
  ConnectionChangeError,
  getConfiguredAnthropicConnection,
  saveAnthropicAPISettings,
  type AnthropicAPISettings,
} from "../index";
import { _resetAnthropicDepsForTests } from "../deps";
import { register } from "../register";

const own = { providerConfigKey: "p", connectionId: "current" };
const other = { providerConfigKey: "legacy", connectionId: "older" };
type Copy = typeof own;
const id = (copy: Copy) => copy.providerConfigKey + "/" + copy.connectionId;
const key = "submitted-secret";
const initial: AnthropicAPISettings = {
  mcpMode: "function-tools", promptCachingEnabled: true, defaultModel: "old-model", lastSavedAt: "yesterday",
};
const cleared = {};
const saved = { ...initial, lastSavedAt: "2026-01-01T00:00:00.000Z" };
const save = (apiKey = key) => saveAnthropicAPISettings({ apiKey });

function service(pointer: Copy | null, faults = "", stored: Record<string, string> = {}) {
  const keys: Record<string, string> = pointer ? { ...stored, [id(pointer)]: "old" } : { ...stored };
  let settings: AnthropicAPISettings = initial;
  let unreadable = faults === "initialRead";
  const calls: string[] = [];
  const fail = (step: string) => faults.split(" ").includes(step);
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  const strict = vi.fn(async (providerConfigKey: string, connectionId: string) => {
    const address = id({ providerConfigKey, connectionId });
    const target = address === id(own) ? "delete" : "deleteOther";
    calls.push(target);
    if (fail(target)) throw new Error(key);
    delete keys[address];
  });
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "@cinatra-ai/host:connector-config": {
      read: () => settings,
      write: (_: string, value: AnthropicAPISettings) => {
        calls.push("settings");
        if (fail("settings") || (fail("model") && calls.indexOf("settings") < calls.length - 1)) throw new Error(key);
        settings = value;
      },
    },
    "nango-system": {
      providerConfigKeys: { claude: own.providerConfigKey },
      connectionIds: { claude: own.connectionId },
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => {
        if (unreadable) throw new Error(key);
        return pointer;
      },
      ensureNangoIntegration: async () => {
        calls.push("setup");
        if (fail("setup")) throw new Error("Setup refused " + key);
      },
      importNangoConnection: async (input: Copy & { credentials: { apiKey: string } }) => {
        calls.push("import");
        if (fail("import")) throw new Error("Import refused " + key);
        if (fail("lateImport")) throw Object.assign(new Error(key), { status: 408 });
        if (fail("refusedKey")) {
          throw Object.assign(new Error("Import refused " + input.credentials.apiKey), { status: 400 });
        }
        if (!fail("ignoredImport")) keys[id(input)] = input.credentials.apiKey;
        if (fail("lostImport")) throw new Error(key);
        if (fail("timedOutImport")) throw Object.assign(new Error(key), { status: 408 });
        if (fail("brokenImport")) throw Object.assign(new Error(key), { status: 503 });
      },
      getNangoCredentials: async (provider: string, connection: string, opts?: { forceRefresh?: boolean }) => {
        const value = keys[provider + "/" + connection] ?? null;
        if (opts?.forceRefresh) {
          calls.push("read");
          if (fail("read")) throw new Error(key);
          // The connection service answers "no key" when it cannot read one.
          const reads = calls.filter((call) => call === "read").length;
          if (reads > 1 && fail("laterRead") || reads > 2 && fail("lastRead")) return null;
          // The service carries out the import after it has answered this reading.
          if (fail("lateImport")) keys[id(own)] = key;
          if (fail("wrong")) return "different";
        }
        return value;
      },
      saveNangoConnectionRecord: async (_: string, { providerConfigKey, connectionId }: Copy) => {
        calls.push("pointer");
        unreadable = fail("unknown");
        // The pointer is one stored value, so a failed write leaves it as it was. Only the
        // disconnect of another person removes it meanwhile, with the other copy it names.
        if (fail("disconnected")) {
          if (pointer && id(pointer) !== id(own)) delete keys[id(pointer)];
          pointer = null;
        }
        if (unreadable || fail("pointer") || fail("disconnected")) throw new Error(key);
        pointer = { providerConfigKey, connectionId };
        if (fail("lostPointer")) throw new Error(key);
      },
      clearNangoConnectionRecords: async () => {
        calls.push("clear");
        unreadable = fail("unknownClear");
        if (unreadable || fail("clear")) throw new Error(key);
        pointer = null;
        if (fail("lostClear")) throw new Error(key);
      },
      deleteNangoConnectionStrict: strict,
    },
  };
  register({
    capabilities: {
      registerProvider: () => {},
      resolveProviders: (name: string) => [{ packageName: "host", impl: services[name] }],
    },
    ui: {
      registerAction: ({ id, handler }) => { actions[id] = handler; },
    },
  } as unknown as Parameters<typeof register>[0]);
  return {
    actions, calls, keys, strict,
    recover() { faults = ""; },
    async state() {
      unreadable = false;
      return [pointer, keys, settings, (await getConfiguredAnthropicConnection())?.apiKey ?? null];
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(saved.lastSavedAt));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  _resetAnthropicDepsForTests();
});

const none = {};
const old = { [id(own)]: "old" };
const legacy = { [id(other)]: "old" };
const fresh = { [id(own)]: key };
const both = { ...legacy, ...fresh };
const nothing = "Nothing was saved.";
const unchanged = "Nothing was saved. The earlier connection was not changed.";
const leftover = "Anthropic is not connected. A copy of the key may still exist at the connection service.";
const unused = "The earlier connection was not changed. A copy of the new key may still exist at the connection service.";
const unsafe = "The Anthropic connection could not be removed and may use a key that was not verified. Disconnect it and save the key again.";
const unknown = "It could not be checked what is stored now.";
const setup = "Setup refused [API key] ";
const refused = "Import refused [API key] ";
const kept = refused + "The earlier connection was not changed.";
const verify = "Nango credential verification failed: the readback value did not match the saved credential. ";
const store = "The connection could not be stored. ";
const settingsError = "The Anthropic key is saved and in use, but the settings could not be written.";

type Outcome = [Copy | null, Record<string, string>, AnthropicAPISettings, string | null, string?];
type Row = [string, Outcome, Outcome, Outcome];
const success: Outcome = [own, fresh, saved, key];
const replaced: Outcome = [own, both, saved, key];
const importFailed: Row = ["import",
  [null, none, initial, null, refused.trim()],
  [null, old, initial, null, refused + leftover],
  [other, legacy, initial, "old", kept]];
// The copy stays: another save can have written it meanwhile.
const pointerFailed: [Outcome, Outcome, Outcome] = [
  [null, fresh, initial, null, store + leftover], success, [other, both, initial, "old", store + unused],
];
const unreadable: [Outcome, Outcome, Outcome] = [
  [null, fresh, initial, null, store + unknown],
  [own, fresh, initial, key, store + unknown],
  [other, both, initial, "old", store + unknown],
];

const lost = "[API key] ";
const lostUnread: [Outcome, Outcome] = [
  [null, fresh, initial, null, lost.trim()],
  [other, both, initial, "old", lost + "The earlier connection was not changed."],
];

const refusedKey: [Outcome, Outcome, Outcome] = [
  [null, none, initial, null, refused + nothing],
  [own, old, initial, "old", refused + unchanged],
  [other, legacy, initial, "old", refused + unchanged],
];

// Each row gives the outcomes for no pointer, our copy and another copy.
const saves: Row[] = [
  ["", success, success, replaced],
  ["setup", [null, none, initial, null, setup + nothing],
    [own, old, initial, "old", setup + unchanged], [other, legacy, initial, "old", setup + unchanged]],
  importFailed,
  ["import read", importFailed[1], [null, old, initial, null, refused + leftover], importFailed[3]],
  ["import read clear", importFailed[1], [own, old, initial, "old", refused + unsafe], importFailed[3]],
  ["import read lostClear", importFailed[1], [null, old, initial, null, refused + leftover], importFailed[3]],
  // A clear refusal wrote nothing, so an unreadable key changes nothing either.
  ["refusedKey", ...refusedKey],
  ["refusedKey read", ...refusedKey],
  ["lostImport", success, success, replaced],
  ["import clear", importFailed[1], [own, old, initial, "old", refused + unsafe], importFailed[3]],
  ["import lostClear", ...importFailed.slice(1) as [Outcome, Outcome, Outcome]],
  // The key arrives after the reading that still showed the old one: no call may use it.
  ["lateImport", lostUnread[0], [null, fresh, initial, null, lost + leftover], lostUnread[1]],
  ["timedOutImport", success, success, replaced],
  ["brokenImport", success, success, replaced],
  // The new key may be the one that is stored: nothing may use it, and the answer must not call it the old one.
  ["lostImport read", lostUnread[0], [null, fresh, initial, null, lost + leftover], lostUnread[1]],
  ["lostImport read clear", lostUnread[0], [own, fresh, initial, key, lost + unsafe], lostUnread[1]],
  ["lostImport read lostClear", lostUnread[0], [null, fresh, initial, null, lost + leftover], lostUnread[1]],
  ["pointer", ...pointerFailed],
  ["lostImport pointer", ...pointerFailed],
  ["disconnected", pointerFailed[0], pointerFailed[0], pointerFailed[0]],
  ["lostPointer", success, success, replaced],
  ["unknown", ...unreadable],
  ["settings", [own, fresh, initial, key, settingsError], [own, fresh, initial, key, settingsError],
    [own, both, initial, key, settingsError]],
];
for (const read of ["wrong", "read"]) {
  const orphan: Outcome = [null, fresh, initial, null, verify + leftover];
  const extra: Outcome = [other, both, initial, "old", verify + unused];
  saves.push(
    [read, orphan, orphan, extra],
    [read + " clear", orphan, [own, fresh, initial, key, verify + unsafe], extra],
    [read + " lostClear", orphan, orphan, extra],
  );
}

const stuck = "The Anthropic connection could not be removed. Try again.";
const warning = "Anthropic is disconnected here. The copy of the key at the connection service may still exist.";
const partial = "Anthropic is disconnected, but its settings could not be cleared. Try again.";
const combined = "Anthropic is disconnected here, but its settings could not be cleared. The copy of the key at the connection service may still exist.";
const gone: Outcome = [null, none, cleared, null];
const stale: Outcome = [null, none, initial, null, partial];
const uncertain: Outcome = [null, none, cleared, null, warning];
const failed: Outcome = [null, none, initial, null, combined];
const stillOwn: Outcome = [own, old, initial, "old", stuck];
const stillOther: Outcome = [other, legacy, initial, "old", stuck];
const emptyOther: Outcome = [other, none, initial, null, stuck];
const removals: Row[] = [
  ["", gone, gone, gone],
  ["clear", gone, stillOwn, emptyOther],
  ["unknownClear", [null, none, initial, null, stuck], stillOwn, emptyOther],
  ["lostClear", gone, gone, gone],
  ["settings", stale, stale, stale],
  ["delete", uncertain, [null, old, cleared, null, warning], uncertain],
  ["deleteOther", gone, gone, stillOther],
  ["settings delete", failed, [null, old, initial, null, combined], failed],
  ["settings deleteOther", stale, stale, stillOther],
];

async function check(work: Promise<unknown>, state: () => Promise<unknown>, expected: Outcome) {
  const [pointer, keys, settings, visible, error] = expected;
  if (error) {
    const result = await work.then(() => expect.unreachable("nothing failed"), (reason) => reason);
    expect(result).toBeInstanceOf(ConnectionChangeError);
    expect(result).toHaveProperty("message", error);
  } else {
    await expect(work).resolves.toStrictEqual(pointer ? settings : undefined);
  }
  expect(await state()).toStrictEqual([pointer, keys, settings, visible]);
}

for (const [index, before] of [null, own, other].entries()) {
  const label = before ? id(before) : "no pointer";
  // A lost reply can hide a committed write or leave the wrong key in use.
  describe("save with " + label, () => {
    it.each(saves.map(([faults, ...outcomes]) => ({ faults, expected: outcomes[index] })))(
      "faults [$faults]", async ({ faults, expected }) => {
        const host = service(before, faults);
        await check(save(), host.state, expected);
        expect(host.strict).not.toHaveBeenCalled();
        expect(host.calls.filter((call) => call === "read")).toHaveLength(faults === "setup" || faults.startsWith("refusedKey") ? 0 : 1);
      },
    );
  });

  // One failed cleanup must not skip the next copy or hide a warning.
  describe("disconnect with " + label, () => {
    it.each(removals.map(([faults, ...outcomes]) => ({ faults, expected: outcomes[index] })))(
      "faults [$faults]", async ({ faults, expected }) => {
        const host = service(before, faults);
        await check(disconnect(), host.state, expected);
        const steps = [...(before === other ? ["deleteOther"] : []), "clear", "settings", "delete"];
        expect(host.calls).toEqual(expected[4] !== stuck ? steps :
          steps.slice(0, steps.indexOf(faults.includes("deleteOther") ? "deleteOther" : "clear") + 1));
        // Whatever failed, the next disconnect still finds every copy.
        host.recover();
        await check(disconnect(), host.state, gone);
      },
    );
  });
}

// The connector's own copy can hold an older key that no pointer names.
describe("a stored key without a pointer", () => {
  const older = { [id(own)]: "older" };
  it.each([
    ["import", null, older, refused + leftover],
    ["import", other, { ...legacy, ...older }, refused + unused],
    ["lateImport", null, fresh, lost + leftover],
    ["lateImport", other, both, lost + unused],
    ["import read", null, older, refused.trim()],
    ["lostImport read", null, fresh, lost.trim()],
    ["lostImport read", other, both, lost + "The earlier connection was not changed."],
    ["import read", other, { ...legacy, ...older }, kept],
    ["ignoredImport", null, older, verify + leftover],
    ["ignoredImport", other, { ...legacy, ...older }, verify + unused],
    ["pointer", null, fresh, store + leftover],
    ["pointer", other, both, store + unused],
  ])("faults [%s]", async (faults, before, keys, error) => {
    const host = service(before, faults, older);
    await check(save(), host.state, [before, keys, initial, before ? "old" : null, error]);
    expect(host.strict).not.toHaveBeenCalled();
  });

  it.each([null, other])("keeps the same key when the import fails and the pointer cannot be written", async (before) => {
    const host = service(before, "import pointer", fresh);
    await check(save(), host.state, before
      ? [other, both, initial, "old", store + unused]
      : [null, fresh, initial, null, store + leftover]);
    expect(host.calls).not.toContain("delete");
  });

  // The service can already hold the key that it refuses now.
  it.each([null, other])("does not use a refused key that is stored already", async (before) => {
    const host = service(before, "refusedKey", fresh);
    await check(save(), host.state, before
      ? [other, both, initial, "old", refused + unchanged]
      : [null, fresh, initial, null, refused + nothing]);
    expect(host.calls).toEqual(["setup", "import"]);
  });

  it("does not call a refused key saved when it is the one in use", async () => {
    const host = service(own, "refusedKey");
    await check(save("old"), host.state, [own, old, initial, "old", refused + unchanged]);
    expect(host.calls).toEqual(["setup", "import"]);
  });

  it("keeps the key when an import without effect ends the connection", async () => {
    const host = service(own, "ignoredImport");
    await check(save(), host.state, [null, old, initial, null, verify + leftover]);
    expect(host.calls).not.toContain("delete");
  });
});

// A failed first read must stop the save before it overwrites a key.
it("reports an unreadable initial pointer", async () => {
  const host = service(own, "initialRead");
  await check(save(), host.state, [own, old, initial, "old", store + unknown]);
  expect(host.calls).toEqual([]);
});

// Matching just the id can erase another integration's key.
describe("provider settings", () => {
  const unrelated = { ...own, providerConfigKey: "unrelated" };
  it("leaves a pointer under a different provider alone on verification failure", async () => {
    const host = service(unrelated, "wrong");
    await check(save(), host.state, [unrelated, { [id(unrelated)]: "old", ...fresh }, initial, "old", verify + unused]);
  });

  it("disconnects only the named copy and its own copy", async () => {
    const host = service(other);
    host.keys[id(unrelated)] = "unrelated";
    host.keys[id(own)] = key;
    await check(disconnect(), host.state, [null, { [id(unrelated)]: "unrelated" }, cleared, null]);
  });
});

// A swallowed deletion or a quoted secret gives the page an unsafe answer.
describe("page notices", () => {
  it("reports strict deletion failure", async () => {
    const host = service(own, "delete");
    await expect(host.actions.clearConnection({})).resolves.toEqual({ banner: "error", message: warning });
    expect(host.strict).toHaveBeenCalledWith(own.providerConfigKey, own.connectionId);
  });

  // The key is stored by then, so the person must not read that everything failed.
  it.each([["model", "latest"], ["laterRead", "another-model"], ["lastRead", "another-model"]])(
    "says that the key is saved when the model of the same form cannot be [%s]", async (faults, defaultModel) => {
      vi.stubGlobal("fetch", async () => Response.json({ data: [{ type: "model", id: "another-model", display_name: "Another", created_at: "2026-01-01T00:00:00Z" }], has_more: false }));
      const host = service(own, faults);
      await expect(host.actions.saveConnection({ apiKey: key, defaultModel })).resolves.toEqual({
        banner: "error", message: settingsError,
      });
      expect(await host.state()).toMatchObject([own, fresh, { defaultModel: "old-model" }, key]);
    },
  );

  it("reports a model that cannot be written without a new key as a failure", async () => {
    const host = service(own, "settings");
    await expect(host.actions.saveConnection({ defaultModel: "latest" })).rejects.toThrow();
    expect(await host.state()).toEqual([own, old, initial, "old"]);
  });

  it("removes the submitted key from service errors for direct saves and the page", async () => {
    const host = service(null, "import");
    const error = await save().catch((reason) => reason);
    expect(error).toBeInstanceOf(ConnectionChangeError);
    expect(error.message).toBe(refused.trim());
    expect(error.stack).not.toContain(key);
    await expect(host.actions.saveConnection({ apiKey: " " + key + " " })).resolves.toEqual({
      banner: "error", message: refused.trim(),
    });
  });
});
