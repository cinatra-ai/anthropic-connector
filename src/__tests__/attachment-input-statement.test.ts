import { describe, it, expect, vi } from "vitest";
import { validateLlmAttachmentInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// The adapter states the attachment input Anthropic accepts through its
// `attachmentInput` member (cinatra-ai/cinatra#5113), so the host needs no rule
// of its own.

// The adapter constructor builds an Anthropic SDK client; stub the SDK so no
// network client is built.
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    constructor(_config: unknown) {}
  },
}));

// The adapter's log writer is the connector's own `writeAnthropicLogFile`
// (from `../telemetry`); mock it so the adapter builds without a host.
vi.mock("../telemetry", () => ({
  writeAnthropicLogFile: vi.fn(async () => {}),
}));

import { createAnthropicProviderAdapter, ANTHROPIC_ATTACHMENT_INPUT } from "../adapter/anthropic-adapter";
import { anthropicUserContent } from "../adapter/adapter-floor";

const MB = 1024 * 1024;

// The rule the host applies for Anthropic before this change. The adapter must
// state exactly this, so the host reading it changes nothing for a person.
const HOST_RULE_TODAY = {
  modelPrefixes: ["claude"],
  mimeTypes: [
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "image/",
  ],
  maxBytes: 32 * MB,
  nativeKind: "anthropic_document",
  cacheTtlMs: 6 * 60 * 60 * 1000,
};

function statement() {
  const attachmentInput = createAnthropicProviderAdapter({ apiKey: "sk-ant-test" }).attachmentInput;
  if (!attachmentInput) throw new Error("the adapter states no attachment input");
  return attachmentInput;
}

describe("the adapter's attachment input statement", () => {
  it("states one rule, the same the host applies today", () => {
    expect(statement()).toBe(ANTHROPIC_ATTACHMENT_INPUT);
    expect(statement().rules).toEqual([HOST_RULE_TODAY]);
  });

  it("passes the SDK check whole, and the host reads the same rule back", () => {
    const checked = validateLlmAttachmentInput(statement());
    expect(checked).toEqual({ ok: true, value: { rules: [HOST_RULE_TODAY] } });
  });

  it("names no media type twice, and a file handed back with the stated label reaches the request", () => {
    const [rule] = statement().rules;
    expect(new Set(rule.mimeTypes).size).toBe(rule.mimeTypes.length);
    const part = { nativeKind: rule.nativeKind, providerFileId: "file_1", mime: "application/pdf" };
    expect(anthropicUserContent("look", [part])).toEqual([
      { type: "text", text: "look" },
      { type: "document", source: { type: "file", file_id: "file_1" } },
    ]);
  });
});
