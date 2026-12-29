import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearAnthropicAPISettings as disconnect,
  ConnectionChangeError,
  saveAnthropicAPISettings,
  getConfiguredAnthropicConnection,
  type AnthropicAPISettings,
} from "../index";
import { _resetAnthropicDepsForTests } from "../deps";
import { register } from "../register";

const own = { providerConfigKey: "p", connectionId: "current" };
const other = { providerConfigKey: "legacy", connectionId: "older" };
type Copy = typeof own;
const id = (copy: Copy) => copy.providerConfigKey + "/" + copy.connectionId;
const secret = "text of the service";
const initial: AnthropicAPISettings = {
  mcpMode: "function-tools", promptCachingEnabled: true, defaultModel: "old-model", lastSavedAt: "yesterday",
};
const cleared = {};

function service(pointer: Copy | null, faults = "") {
  const keys: Record<string, string> = pointer ? { [id(pointer)]: "old" } : {};
  let settings: AnthropicAPISettings = initial;
  let unreadable = faults.split(" ").includes("read");
  const calls: string[] = [];
  const fail = (step: string) => faults.split(" ").includes(step);
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  const strict = vi.fn(async (providerConfigKey: string, connectionId: string) => {
    const address = id({ providerConfigKey, connectionId });
    const target = address === id(own) ? "delete" : "deleteOther";
    calls.push(target);
    if (fail(target)) throw new Error(secret);
    delete keys[address];
  });
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "@cinatra-ai/host:connector-config": {
      read: () => settings,
      write: (_: string, value: AnthropicAPISettings) => {
        calls.push("settings");
        if (fail("settings")) throw new Error(secret);
        settings = value;
      },
    },
    "nango-system": {
      providerConfigKeys: { claude: own.providerConfigKey },
      connectionIds: { claude: own.connectionId },
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => {
        if (unreadable) throw new Error(secret);
        return pointer;
      },
      getNangoCredentials: async (provider: string, connection: string) => keys[provider + "/" + connection] ?? null,
      clearNangoConnectionRecords: async () => {
        calls.push("clear");
        unreadable = fail("unknownClear");
        if (unreadable || fail("clear")) throw new Error(secret);
        pointer = null;
        if (fail("lostClear")) throw new Error(secret);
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
    services,
    recover() { faults = ""; unreadable = false; },
    async state() {
      unreadable = false;
      return [pointer, keys, settings, (await getConfiguredAnthropicConnection())?.apiKey ?? null];
    },
  };
}

afterEach(() => {
  _resetAnthropicDepsForTests();
});

const none = {};
const old = { [id(own)]: "old" };
const legacy = { [id(other)]: "old" };
const both = { ...legacy, [id(own)]: "own" };
type Outcome = [Copy | null, Record<string, string>, AnthropicAPISettings, string | null, string?];
type Row = [string, Outcome, Outcome, Outcome];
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
    await expect(work).resolves.toBeUndefined();
  }
  expect(await state()).toStrictEqual([pointer, keys, settings, visible]);
}

for (const [index, before] of [null, own, other].entries()) {
  const label = before ? id(before) : "no pointer";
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

// Without the pointer, the address of another copy is unknown, so nothing may change.
describe("a pointer that cannot be read", () => {
  it.each([[own, stillOwn], [other, stillOther]] as const)("changes nothing (%o)", async (before, expected) => {
    const host = service(before, "read");
    await check(disconnect(), host.state, expected);
    expect(host.calls).toEqual([]);
    host.recover();
    await check(disconnect(), host.state, gone);
  });
});

// Saving takes the deletion it always took, and one failed cleanup never skips the other.
describe("a saved key that does not read back", () => {
  const unverified = { [id(own)]: "another" };
  it.each<[string, string, Copy | null, Record<string, string>]>([
    ["nothing fails", "", null, none],
    ["the deletion fails", "previous", null, unverified],
    ["clearing the pointer fails", "clear", own, none],
  ])("when %s, exactly what could not be removed stays", async (_, faults, pointer, keys) => {
    const host = service(own, faults);
    const surface = host.services["nango-system"] as Record<string, unknown>;
    const previous = vi.fn(async (provider: string, connection: string) => {
      host.calls.push("previous");
      if (faults.includes("previous")) throw new Error(secret);
      delete host.keys[provider + "/" + connection];
    });
    // A service from before the deletion that reports a failure.
    delete surface.deleteNangoConnectionStrict;
    Object.assign(surface, {
      deleteNangoConnection: previous,
      ensureNangoIntegration: async () => {},
      importNangoConnection: async () => { host.keys[id(own)] = "another"; },
    });
    const error = await saveAnthropicAPISettings({ apiKey: "new" }).catch((reason: unknown) => reason);
    expect(error).toHaveProperty("message", expect.stringContaining("did not match the saved credential"));
    expect(host.calls).toEqual(["previous", "clear"]);
    expect(await host.state()).toStrictEqual([pointer, keys, initial, null]);
  });
});

// Only the same provider setting with the same id is the connector's own copy.
describe("provider settings", () => {
  const unrelated = { ...own, providerConfigKey: "unrelated" };
  it("keeps the own copy beside another pointer while a step fails", async () => {
    for (const [faults, expected] of [
      ["deleteOther", [other, both, initial, "old", stuck]],
      ["clear", [other, { [id(own)]: "own" }, initial, null, stuck]],
      ["delete", [null, { [id(own)]: "own" }, cleared, null, warning]],
      ["settings delete", [null, { [id(own)]: "own" }, initial, null, combined]],
    ] as [string, Outcome][]) {
      const host = service(other, faults);
      host.keys[id(own)] = "own";
      await check(disconnect(), host.state, expected);
      host.recover();
      await check(disconnect(), host.state, gone);
    }
  });
  it("disconnects only the named copy and its own copy", async () => {
    const host = service(other);
    host.keys[id(unrelated)] = "unrelated";
    host.keys[id(own)] = "older";
    await check(disconnect(), host.state, [null, { [id(unrelated)]: "unrelated" }, cleared, null]);
  });
  it.each([
    ["the same connection id under another provider setting", unrelated],
    ["another connection id under its own provider setting", { ...own, connectionId: "older" }],
  ])("deletes a copy with %s, and its own copy", async (_, pointer) => {
    const host = service(pointer);
    host.keys[id(own)] = "older";
    await check(disconnect(), host.state, gone);
    expect(host.calls).toEqual(["deleteOther", "clear", "settings", "delete"]);
  });
});

// A swallowed deletion or a quoted secret gives the page an unsafe answer.
describe("page notices", () => {
  it("reports strict deletion failure", async () => {
    const host = service(own, "delete");
    await expect(host.actions.clearConnection({})).resolves.toEqual({ banner: "error", message: warning });
    expect(host.strict).toHaveBeenCalledWith(own.providerConfigKey, own.connectionId);
  });
});
