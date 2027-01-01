/**
 * cinatra-ai/cinatra#7903: the tool `web_fetch` opens the page at a given address.
 * It goes out as Anthropic's own `web_fetch` tool; `web_search` only searches and
 * stays as it was. The real adapter runs; the SDK is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmTool } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

const { messagesCreate } = vi.hoisted(() => ({ messagesCreate: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    beta = { messages: { create: messagesCreate } };
    messages = { create: messagesCreate };
  },
}));
vi.mock("../telemetry", () => ({ writeAnthropicLogFile: vi.fn(async () => {}) }));

import { createAnthropicProviderAdapter } from "../adapter/anthropic-adapter";

const WEB_FETCH = { type: "web_fetch" } as unknown as LlmTool;
const adapter = () => createAnthropicProviderAdapter({ apiKey: "test-key" } as never);
const sentTools = async (tools: LlmTool[]) => {
  await adapter().generate({ system: "s", prompt: "p", tools });
  return (messagesCreate.mock.calls[0]![0] as { tools?: unknown }).tools;
};

beforeEach(() => {
  messagesCreate.mockReset();
  messagesCreate.mockResolvedValue({
    content: [{ type: "text", text: "done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
});

describe("the tool web_fetch", () => {
  it("is stated by the adapter", () => {
    expect((adapter() as { webFetch?: true }).webFetch).toBe(true);
  });

  it("goes out as the provider's own page tool", async () => {
    expect(await sentTools([WEB_FETCH])).toEqual([{ type: "web_fetch_20250910", name: "web_fetch" }]);
  });

  it("is not added to a call that offers web_search alone", async () => {
    expect(await sentTools([{ type: "web_search" }])).toEqual([{ type: "web_search_20250305", name: "web_search" }]);
  });
});
