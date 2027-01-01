// What this connector offers, written out: a change of the manifest changes this file
// too. Core runs this suite when it takes a new version of the connector.

import { expect, it } from "vitest";

import manifest from "../../package.json";

it("declares the Anthropic provider, models and capabilities", () => {
  const { provider, models, capabilities } = manifest.cinatra.llmProvider;
  expect(provider).toBe("anthropic");
  expect(models.allowed).toEqual([
    "claude-opus-5-6",
    "claude-sonnet-4-6",
    "claude-opus-4-7",
    "claude-3-7-sonnet-latest",
    "claude-3-5-haiku-latest",
  ]);
  expect(models.default).toBe("claude-opus-5-6");
  expect(models.allowed).toContain(models.default);
  expect(capabilities).toEqual({
    function_tools: true,
    media_input: false,
    native_mcp: { status: "native", approval: "unsupported" },
  });
});
