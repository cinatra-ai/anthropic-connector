// Contract fixtures for the declarative setup DSL (cinatra.configSchema).
//
// The Anthropic connector ships a `uiSurface:"schema-config"` declaration
// (cinatra#782) so the host renders its setup page from DATA with NO rebuild —
// retiring the bundled-react settings/setup pages. These tests pin the declared
// `cinatra.configSchema` (the grammar itself is checked by cinatra's shared
// conformance check).

import { describe, expect, it } from "vitest";
// The package.json is the manifest the host materializes; the configSchema under
// `cinatra` is the exact data the renderer parses.
import pkg from "../../package.json" with { type: "json" };
import { DECLARED_DEFAULT_CLAUDE_MODEL, LATEST_MODEL_OPTION } from "../model-rules";

const configSchema = (pkg as { cinatra?: { configSchema?: unknown } }).cinatra
  ?.configSchema;

describe("anthropic-connector cinatra.configSchema", () => {
  it('declares uiSurface:"schema-config" and requests the "ui" + "capabilities" host ports', () => {
    const cinatra = (pkg as { cinatra: Record<string, unknown> }).cinatra;
    expect(cinatra.uiSurface).toBe("schema-config");
    expect(cinatra.requestedHostPorts).toContain("ui");
    expect(cinatra.requestedHostPorts).toContain("capabilities");
  });

  it("opts in to setup-form hydration: root hydrateAction names the currentConfig read action", () => {
    // The host invokes the declared action SERVER-SIDE at setup render and
    // threads the sanitized NON-SECRET result in as the form's initialValues
    // (see register-ui-actions.test.ts — the read is manage-gated and returns
    // only the persisted defaultModel, never the apiKey).
    expect((configSchema as { hydrateAction?: string }).hydrateAction).toBe("currentConfig");
  });

  it("covers every setup element the API-key connection needs", () => {
    const fields = (configSchema as { fields: Array<Record<string, unknown>> })
      .fields;
    const byKind = (k: string) => fields.filter((f) => f.kind === k);

    // secret api key.
    expect(byKind("secret").map((f) => f.key)).toContain("apiKey");

    // default-model select: its options come from the key's own model list, and an
    // untouched form follows the latest model.
    const select = byKind("dynamic-select-options").find((f) => f.key === "defaultModel");
    expect(select).toMatchObject({ optionsAction: "listModels", defaultValue: LATEST_MODEL_OPTION });

    // status-probe + readiness advisory, both referencing registered probes.
    expect(byKind("status-probe")[0]?.actionId).toBe("connectionStatus");
    expect(byKind("advisory")[0]?.probeActionId).toBe("connectionServiceReady");

    // save + clear named actions carry the canonical connect/disconnect roles
    // (owner ruling, connector-setup epic 2026-07-10 → design app-connectors §II
    // items 7/8/15/16). clearConnection drops its `confirm` — the host
    // renderer's neutral AlertDialog is now the sole confirmation path.
    const namedActions = byKind("named-action");
    const actionIds = namedActions.map((f) => f.actionId);
    expect(actionIds).toEqual(
      expect.arrayContaining(["saveConnection", "clearConnection"]),
    );
    const save = namedActions.find((f) => f.actionId === "saveConnection");
    const clear = namedActions.find((f) => f.actionId === "clearConnection");
    expect(save?.role).toBe("connect");
    expect(clear?.role).toBe("disconnect");
    expect(clear?.confirm).toBeUndefined();

    // saved / cleared / error banner variants.
    const banner = byKind("banner")[0];
    expect(banner).toBeDefined();
    const variantNames = (banner.variants as Array<{ name: string }>).map(
      (v) => v.name,
    );
    expect(variantNames).toEqual(
      expect.arrayContaining(["saved", "cleared", "error"]),
    );
  });

  it("declares the default model the connector itself declares, and allows it", () => {
    const { models } = pkg.cinatra.llmProvider;
    expect(models.default).toBe(DECLARED_DEFAULT_CLAUDE_MODEL);
    expect(models.allowed).toContain(DECLARED_DEFAULT_CLAUDE_MODEL);
  });

  describe("tabs — Skills + Help (cinatra-ai/cinatra#44)", () => {
    const tabs = (configSchema as { tabs?: Array<Record<string, unknown>> }).tabs ?? [];
    const byId = (id: string) => tabs.find((t) => t.id === id);

    it("declares exactly the Skills and Help tabs", () => {
      expect(tabs.map((t) => t.id)).toEqual(["skills", "help"]);
    });

    it("Skills tab carries the sync-enabled toggle, a capability-gated advisory, and its own save + banner", () => {
      const skills = byId("skills");
      expect(skills).toBeDefined();
      const fields = skills!.fields as Array<Record<string, unknown>>;
      const byKind = (k: string) => fields.filter((f) => f.kind === k);

      const toggle = byKind("boolean").find((f) => f.key === "skillSyncEnabled");
      expect(toggle).toBeDefined();
      expect(toggle?.defaultValue).toBe(false);

      const advisory = byKind("advisory")[0];
      expect(advisory?.probeActionId).toBe("skillsCapabilityReady");
      expect(advisory?.whenReady).toMatch(/not ZDR-eligible/i);
      expect(advisory?.whenNotReady).toMatch(/not available/i);

      const namedActions = byKind("named-action");
      expect(namedActions.map((f) => f.actionId)).toContain("saveSkills");

      const banner = byKind("banner")[0];
      const variantNames = (banner!.variants as Array<{ name: string }>).map((v) => v.name);
      expect(variantNames).toEqual(expect.arrayContaining(["skillsSaved", "skillsUnavailable", "error"]));
    });

    it("Help tab is read-only (no named-action / no Save) and carries the setup how-to", () => {
      const help = byId("help");
      expect(help).toBeDefined();
      const fields = help!.fields as Array<Record<string, unknown>>;
      expect(fields.every((f) => f.kind === "advisory")).toBe(true);
      expect(fields.some((f) => (f.whenReady as string).includes("console.anthropic.com"))).toBe(true);
    });

    it("every declared action id used by a tab field is registered by register.ts's ctx.ui.registerAction calls", async () => {
      // Cross-check against the source text rather than importing register.ts
      // (which requires a full ExtensionHostContext) — every actionId/
      // probeActionId declared in the manifest must have a matching
      // `id: "<name>"` registration, or the host action-dispatch endpoint would
      // 404 it at runtime.
      const fs = await import("node:fs");
      const registerSrc = fs.readFileSync(new URL("../register.ts", import.meta.url), "utf8");
      const allTabFields = tabs.flatMap((t) => t.fields as Array<Record<string, unknown>>);
      const actionIds = new Set<string>();
      for (const f of allTabFields) {
        if (typeof f.actionId === "string") actionIds.add(f.actionId);
        if (typeof f.probeActionId === "string") actionIds.add(f.probeActionId);
      }
      expect(actionIds.size).toBeGreaterThan(0);
      for (const id of actionIds) {
        expect(registerSrc, `expected register.ts to register action "${id}"`).toMatch(
          new RegExp(`id:\\s*"${id}"`),
        );
      }
    });
  });
});
