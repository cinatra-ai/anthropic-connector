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
import { listModels } from "../latest-model";

vi.mock("../latest-model", () => ({ listModels: vi.fn(), latestModel: vi.fn() }));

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

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function service(pointer: Copy | null, faults = "", stored: Record<string, string> = {}) {
  const keys: Record<string, string> = pointer ? { ...stored, [id(pointer)]: "old" } : { ...stored };
  let settings: AnthropicAPISettings = initial;
  let unreadable = faults === "initialRead";
  const calls: string[] = [];
  const fail = (step: string) => faults.split(" ").includes(step);
  const pauses = new Map<string, () => Promise<void>>();
  function pause(step: string) {
    const entered = gate();
    const release = gate();
    pauses.set(step, () => {
      entered.open();
      return release.wait;
    });
    return { entered: entered.wait, release: release.open };
  }
  async function step(name: string) {
    calls.push(name);
    await pauses.get(name)?.();
  }
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  const strict = vi.fn(async (providerConfigKey: string, connectionId: string) => {
    const address = id({ providerConfigKey, connectionId });
    const target = address === id(own) ? "delete" : "deleteOther";
    await step(target);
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
        if (fail("settings")) throw new Error(key);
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
        await step("setup");
        if (fail("setup")) throw new Error("Setup refused " + key);
      },
      importNangoConnection: async (input: Copy & { credentials: { apiKey: string } }) => {
        await step("import");
        if (fail("import")) throw new Error("Import refused " + key);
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
          await step(calls.includes("read") ? "lastRead" : "read");
          if (fail("read")) throw new Error(key);
          if (fail("wrong")) return "different";
        }
        return value;
      },
      saveNangoConnectionRecord: async (_: string, { providerConfigKey, connectionId }: Copy) => {
        await step("pointer");
        unreadable = fail("unknown");
        if (fail("wipedPointer")) pointer = null;
        if (unreadable || fail("pointer") || fail("wipedPointer")) throw new Error(key);
        pointer = { providerConfigKey, connectionId };
        if (fail("lostPointer")) throw new Error(key);
      },
      clearNangoConnectionRecords: async () => {
        await step("clear");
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
    actions, calls, keys, pause, strict,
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
  _resetAnthropicDepsForTests();
});

const none = {};
const old = { [id(own)]: "old" };
const legacy = { [id(other)]: "old" };
const fresh = { [id(own)]: key };
const both = { ...legacy, ...fresh };
const nothing = "Nothing was saved.";
const unchanged = "Nothing was saved. The earlier connection was not changed.";
const removed = "Nothing was saved, and Anthropic is disconnected.";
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
  [own, old, initial, "old", refused + unchanged],
  [other, legacy, initial, "old", kept]];
const pointerFailed: Row = ["pointer",
  [null, none, initial, null, store + nothing], success,
  [other, legacy, initial, "old", store + unchanged]];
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
  ["timedOutImport", success, success, replaced],
  ["brokenImport", success, success, replaced],
  ["lostImport delete", success, success, replaced],
  // The new key may be the one that is stored: nothing may use it, and the answer must not call it the old one.
  ["lostImport read", lostUnread[0], [null, fresh, initial, null, lost + leftover], lostUnread[1]],
  ["lostImport read clear", lostUnread[0], [own, fresh, initial, key, lost + unsafe], lostUnread[1]],
  ["lostImport read lostClear", lostUnread[0], [null, fresh, initial, null, lost + leftover], lostUnread[1]],
  pointerFailed,
  ["pointer delete", [null, fresh, initial, null, store + leftover], success,
    [other, both, initial, "old", store + unused]],
  ["lostImport pointer", [null, fresh, initial, null, store + leftover], success,
    [other, both, initial, "old", store + unused]],
  ["wipedPointer", [null, none, initial, null, store + nothing], [null, none, initial, null, store + removed],
    [null, legacy, initial, null, store + removed]],
  ["lostPointer", success, success, replaced],
  ["lostPointer delete", success, success, replaced],
  ["unknown", ...unreadable],
  ["unknown delete", ...unreadable],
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
    const result = await work.catch((reason) => reason);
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
        expect(host.calls.filter((call) => call.endsWith("Read") || call === "read")).toHaveLength(faults === "setup" || faults.startsWith("refusedKey") ? 0 : 1);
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
    ["import", null, older, refused + nothing],
    ["import", other, { ...legacy, ...older }, refused + unchanged],
    ["import read", null, older, refused.trim()],
    ["lostImport read", null, fresh, lost.trim()],
    ["lostImport read", other, both, lost + "The earlier connection was not changed."],
    ["import read", other, { ...legacy, ...older }, kept],
    ["ignoredImport", null, older, verify + leftover],
    ["ignoredImport", other, { ...legacy, ...older }, verify + unused],
    ["pointer", null, none, store + nothing],
    ["pointer", other, legacy, store + unchanged],
  ])("faults [%s]", async (faults, before, keys, error) => {
    const host = service(before, faults, older);
    await check(save(), host.state, [before, keys, initial, before ? "old" : null, error]);
    // Only a key that the service showed as the one of this save is removed.
    expect(host.calls.includes("delete")).toBe(faults === "pointer");
  });

  it.each([null, other])("keeps the same key when the import is refused and the pointer fails", async (before) => {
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

// A late write or delete can undo the next person's change.
describe("connection order", () => {
  it.each(["setup", "import", "read", "pointer"])("disconnect waits at %s", async (step) => {
    const host = service(own);
    const hold = host.pause(step);
    const first = save().then((answer) => {
      host.calls.push("answered");
      return answer;
    });
    await hold.entered;
    const second = disconnect();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(host.calls).not.toContain("clear");
    expect(host.strict).not.toHaveBeenCalled();
    hold.release();
    await expect(first).resolves.toStrictEqual({ ...saved, lastSavedAt: "2026-01-01T00:00:06.000Z" });
    await check(second, host.state, gone);
    expect(host.calls.slice(-4)).toEqual(["answered", "clear", "settings", "delete"]);
  });

  it("saves only after deletion finishes", async () => {
    const host = service(own);
    const hold = host.pause("delete");
    const first = disconnect();
    await hold.entered;
    const second = save();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.calls).toEqual(["clear", "settings", "delete"]);
    hold.release();
    await first;
    const next = { lastSavedAt: saved.lastSavedAt };
    await check(second, host.state, [own, fresh, next, key]);
  });

  it("keeps the second save", async () => {
    const host = service(null);
    const hold = host.pause("import");
    const first = save("first");
    await hold.entered;
    const second = save();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.calls).toEqual(["setup", "import"]);
    hold.release();
    await first;
    await check(second, host.state, success);
  });

  it("continues after failure", async () => {
    const host = service(own, "setup");
    const first = save();
    const second = disconnect();
    await expect(first).rejects.toThrow(setup + unchanged);
    await check(second, host.state, gone);
  });

  it("lets a blank submission see the preceding save", async () => {
    service(null);
    const first = save();
    const second = save(" ");
    await first;
    await expect(second).resolves.toStrictEqual({ lastSavedAt: saved.lastSavedAt });
  });

  it("allows both disconnects", async () => {
    const host = service(other);
    await expect(Promise.all([disconnect(), disconnect()])).resolves.toEqual([undefined, undefined]);
    expect(host.calls).toEqual(["deleteOther", "clear", "settings", "delete", "clear", "settings", "delete"]);
    expect(await host.state()).toStrictEqual([null, none, cleared, null]);
  });

  it("expires only the waiter and keeps its successor behind the running save", async () => {
    const host = service(null);
    const hold = host.pause("import");
    const first = save();
    await hold.entered;
    const expired = disconnect().catch((error) => error);
    await vi.advanceTimersByTimeAsync(29_000);
    const next = save("last");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await expired).toBeInstanceOf(ConnectionChangeError);
    expect((await expired).message).toBe(
      "Another change to the Anthropic connection is still running. Nothing was changed. Try again.",
    );
    expect(host.calls).toEqual(["setup", "import"]);
    hold.release();
    const later = { ...saved, lastSavedAt: "2026-01-01T00:00:30.000Z" };
    await expect(first).resolves.toStrictEqual(later);
    await next;
    expect(host.calls).not.toContain("clear");
    expect(await host.state()).toStrictEqual([own, { [id(own)]: "last" }, later, "last"]);
  });
});

// A blocked process runs its timers late, so the timer alone cannot end a wait.
it("does not start a change whose time is over although no timer has run", async () => {
  const host = service(own);
  const hold = host.pause("import");
  const first = save();
  await hold.entered;
  const late = disconnect().catch((error) => error);
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_000);
  hold.release();
  await expect(first).resolves.toStrictEqual(saved);
  expect(await late).toBeInstanceOf(ConnectionChangeError);
  expect((await late).message).toBe(
    "Another change to the Anthropic connection is still running. Nothing was changed. Try again.",
  );
  clock.mockRestore();
  expect(host.calls).not.toContain("clear");
  expect(await host.state()).toStrictEqual([own, fresh, saved, key]);
  await check(disconnect(), host.state, gone);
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

// A slow model check can put the choice back after a disconnect.
describe("model writes", () => {
  const model = { id: "claude-opus-4-7", display_name: "Opus" };
  it("finishes the final comparison and write before disconnect", async () => {
    const host = service(own);
    vi.mocked(listModels).mockResolvedValueOnce([model]);
    const hold = host.pause("lastRead");
    const choice = host.actions.saveConnection({ defaultModel: model.id });
    await hold.entered;
    const removal = disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.calls).not.toContain("clear");
    hold.release();
    await expect(choice).resolves.toEqual({ banner: "saved" });
    await check(removal, host.state, gone);
    expect(host.calls).toEqual(["read", "lastRead", "settings", "clear", "settings", "delete"]);
  });

  it("queues Latest behind a change that started during the key save", async () => {
    const host = service(own);
    const writing = host.pause("pointer");
    const clearing = host.pause("clear");
    const choice = host.actions.saveConnection({ apiKey: key, defaultModel: "latest" });
    await writing.entered;
    const removal = disconnect();
    writing.release();
    await clearing.entered;
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(choice).resolves.toEqual({
      banner: "error",
      message: "The default model was not changed: another change to the connection is still running. Try again.",
    });
    expect(await host.state()).toStrictEqual([own, fresh, saved, key]);
    clearing.release();
    await check(removal, host.state, gone);
  });

  it("allows changes during listing and reports only the model timeout", async () => {
    const host = service(own);
    const listed = gate();
    const resume = gate();
    vi.mocked(listModels).mockImplementationOnce(async () => {
      listed.open();
      await resume.wait;
      return [model];
    });
    const choice = host.actions.saveConnection({ apiKey: key, defaultModel: model.id });
    await listed.wait;
    const hold = host.pause("clear");
    const removal = disconnect();
    await hold.entered;
    resume.open();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(choice).resolves.toEqual({
      banner: "error",
      message: "The default model was not changed: another change to the connection is still running. Try again.",
    });
    hold.release();
    await check(removal, host.state, gone);
  });
});

// A swallowed deletion or a quoted secret gives the page an unsafe answer.
describe("page notices", () => {
  it("reports strict deletion failure", async () => {
    const host = service(own, "delete");
    await expect(host.actions.clearConnection({})).resolves.toEqual({ banner: "error", message: warning });
    expect(host.strict).toHaveBeenCalledWith(own.providerConfigKey, own.connectionId);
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
