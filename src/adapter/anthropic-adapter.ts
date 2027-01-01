import Anthropic from "@anthropic-ai/sdk";
import type {
  Message,
  MessageParam,
  ContentBlockParam,
  ToolUseBlock,
  TextBlockParam,
  RawMessageStreamEvent,
  Tool,
  ToolUnion,
} from "@anthropic-ai/sdk/resources/messages";
import type {
  LlmProviderAdapter,
  LlmTool,
  LlmFunctionTool,
  LlmToolParameterSchema,
  LlmShellTool,
  LlmMcpServerTool,
  LlmContainerSkillsTool,
  LlmToolCall,
  GenerateInput,
  StreamInput,
  FileInputGenerateInput,
  LlmResponse,
  LlmUsageData,
  UploadFileInput,
  LlmFileReference,
  LlmSandboxExecutionTool,
  LlmBatchV2SubmitInput,
  LlmBatchV2SubmitResult,
  LlmBatchV2State,
  LlmBatchV2Outcome,
  LlmAttachmentInputSurface,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
// Guarded native attachment emission.
import {
  anthropicUserContent,
  hasAnthropicDocuments,
  resolvedAttachmentsPerMessage,
} from "./adapter-floor";
import { writeAnthropicLogFile } from "../telemetry";
import { guardExits, withoutKey } from "../without-key";
import { answerUntilStop, stoppedError, streamStop } from "./stream-stop";
import { listModels } from "../latest-model";
import { DECLARED_DEFAULT_CLAUDE_MODEL, effortFor, outputLimitFor } from "../model-rules";
import { allText, jsonText } from "./answer-text";
// Batch-v2 (cinatra#2396): the pure Message-Batches ⟷ neutral-contract mappers.
import {
  toAnthropicBatchRequest,
  toNeutralBatchState,
  toNeutralBatchStatus,
  toNeutralOutcome,
} from "./anthropic-batch-v2";
import { acceptedOutputSchema } from "./output-schema";
import {
  BatchNotSupportedError,
  BatchResultsNotReadyError,
  AnthropicFunctionToolSkillError,
  NativeMcpCapabilityRequiredError,
  McpApprovalUnsupportedError,
} from "./adapter-errors";
import {
  isContainerSkillsTool,
  assertNoFunctionToolSkillDelivery,
  buildContainerSkillsParam,
  CONTAINER_SKILLS_CODE_EXECUTION_ENTRY,
} from "./anthropic-skill-tools";
// Exec-plane S2 (cinatra#1707): the contractual sandbox tool name — the
// Anthropic translation is a plain function tool with input_schema, classified
// as its own union member so MCP-mode tool stripping never removes it.
import { SANDBOX_EXECUTE_TOOL_NAME } from "./adapter-floor";

export type AnthropicConnectionConfig = {
  apiKey: string;
  defaultModel?: string;
  mcpMode?: "native" | "function-tools";
  promptCachingEnabled?: boolean;
};

const MAX_TOOL_RESULT_CHARS = 8000;

/**
 * The longest output limit the SDK sends without streaming
 * (https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration,
 * "Long requests", read on 2026-12-25).
 */
const MAX_UNSTREAMED_TOKENS = 21_333;
const MCP_CLIENT_BETA = "mcp-client-2025-11-20" as const;
const FILES_API_BETA = "files-api-2025-04-14" as const;
// Beta stack required alongside MCP_CLIENT_BETA when a container.skills request
// is issued.
const CODE_EXECUTION_BETA = "code-execution-2025-08-25" as const;
const SKILLS_BETA = "skills-2025-10-02" as const;

/**
 * The files a chat or agent attachment may hand to Anthropic as the provider's
 * own file reference, stated by the adapter so the host needs no rule of its
 * own (cinatra-ai/cinatra#5113). Plain data, checked by the host with
 * `validateLlmAttachmentInput`: model ids that start with `claude` take PDF,
 * plain text, Markdown, CSV and JSON files and every `image/...` type, up to 32
 * MB each. The host hands each such file back labelled `anthropic_document`,
 * the label this adapter selects resolved attachments by. The host may reuse an
 * uploaded file's reference for six hours.
 */
export const ANTHROPIC_ATTACHMENT_INPUT: LlmAttachmentInputSurface = {
  rules: [
    {
      modelPrefixes: ["claude"],
      mimeTypes: [
        "application/pdf",
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
        "image/",
      ],
      maxBytes: 32 * 1024 * 1024,
      nativeKind: "anthropic_document",
      cacheTtlMs: 6 * 60 * 60 * 1000,
    },
  ],
};
const CONTAINER_SKILLS_BETAS = [
  CODE_EXECUTION_BETA,
  SKILLS_BETA,
  FILES_API_BETA,
] as const;

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

function createClient(config: AnthropicConnectionConfig) {
  return new Anthropic({ apiKey: config.apiKey });
}

// ---------------------------------------------------------------------------
// Tool helpers
// ---------------------------------------------------------------------------

function isFunctionTool(tool: LlmTool): tool is LlmFunctionTool {
  return !("type" in tool) || tool.type === "function" || tool.type === undefined;
}

function isShellTool(tool: LlmTool): tool is LlmShellTool {
  return "type" in tool && tool.type === "shell";
}

function findShellTool(tools: LlmTool[]): LlmShellTool | undefined {
  return tools.find(isShellTool);
}

function isSandboxExecutionTool(
  tool: LlmTool,
): tool is LlmSandboxExecutionTool {
  return "type" in tool && tool.type === "sandbox_execution";
}

/**
 * Dispatch a `sandbox_execute` tool_use (exec-plane S2, cinatra#1707): parse
 * the model's `{commands, timeout_ms}` input, run it on the execution plane
 * via the sandbox tool's broker-bound executor, and JSON-encode the
 * per-command outputs for the tool_result block.
 */
async function executeSandboxToolUse(
  tools: LlmTool[],
  args: Record<string, unknown>,
): Promise<string> {
  const sandboxTool = tools.find(isSandboxExecutionTool);
  if (!sandboxTool) {
    return JSON.stringify({ error: `Unknown tool: ${SANDBOX_EXECUTE_TOOL_NAME}` });
  }
  const commands = Array.isArray(args.commands)
    ? args.commands.filter((c): c is string => typeof c === "string")
    : [];
  if (commands.length === 0) {
    return JSON.stringify({ error: "sandbox_execute requires a non-empty `commands` array." });
  }
  const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : null;
  const outputs = await sandboxTool.execute({ commands, timeoutMs });
  return JSON.stringify(
    outputs.map((o) => ({
      stdout: o.stdout,
      stderr: o.stderr,
      outcome:
        o.outcome.type === "exit"
          ? { type: "exit", exit_code: o.outcome.exitCode }
          : { type: "timeout" },
    })),
  );
}

function isMcpServerTool(tool: LlmTool): tool is LlmMcpServerTool {
  return "type" in tool && tool.type === "mcp";
}

/** The capability value that pins a request to genuine native MCP. */
const NATIVE_MCP_CAPABILITY = "native_mcp";

/**
 * cinatra#2776 item 3 — read `capabilityRequired` off ANY adapter input
 * defensively.
 *
 * `GenerateInput` has carried the field since #1712; `StreamInput` gains it in
 * the HOST phase of #2776. This connector is pinned by sha and must run against
 * BOTH an old host (no field on `StreamInput`) and the new one, so the value is
 * read through a widening cast rather than off the declared type. Reading it
 * this way is behavior-identical on a host that does declare it, and yields
 * `undefined` — the pre-existing "no requirement" case — on one that does not.
 */
function readCapabilityRequired(input: unknown): string | undefined {
  const value = (input as { capabilityRequired?: unknown } | null | undefined)
    ?.capabilityRequired;
  return typeof value === "string" ? value : undefined;
}

/**
 * cinatra#2776 item 3(a)(b) — the UNIVERSAL native-MCP requirement guard.
 *
 * Owner ruling (2026-08-15): the chat and widget runtimes always declare
 * `capabilityRequired: "native_mcp"` for the self-MCP toolbox, and Anthropic's
 * `function-tools` mode is a HARD REFUSAL there — function-tool emulation is not
 * native MCP (the MCP Injection Rule), so flattening the self-MCP catalog into
 * inline `input_schema` tools must never happen under that requirement.
 *
 * Two properties this helper exists to guarantee:
 *   1. It is called from BOTH `generate()` and `stream()` — the stream path had
 *      NO check at all before #2776 and reached `fetchMcpToolsAsLlmFunctionTools`
 *      directly (the credential-bearing `tools/list` egress).
 *   2. It is UNIVERSAL whenever an MCP server tool is present: the previous
 *      generate-side guard excluded container-skills requests
 *      (`!hasContainerSkills`), which made a built-in chat assistant fail on the
 *      container-skills error instead of the ruled `native_mcp` refusal —
 *      fail-closed by accident, and no cover at all for a skill-less stream.
 *      The `native_mcp` refusal now takes precedence over the container-skills
 *      refusal, so the error class is the same on every surface.
 *
 * MUST be called BEFORE any MCP `tools/list` fetch or provider request.
 */
function assertNativeMcpCapabilitySatisfiable(args: {
  capabilityRequired: string | undefined;
  mcpMode: "native" | "function-tools";
  mcpServerToolCount: number;
}): void {
  if (
    args.capabilityRequired === NATIVE_MCP_CAPABILITY &&
    args.mcpMode === "function-tools" &&
    args.mcpServerToolCount > 0
  ) {
    throw new NativeMcpCapabilityRequiredError("anthropic");
  }
}

/**
 * llm-providers S2 (#1713, AC2) — approval-vocabulary fail-closed refusal.
 * Anthropic's declared `approval` capability is "unsupported": neither the
 * native `mcp_servers` serialization nor the function-tools bridge carries any
 * approval knob, so an `approval: "approval_required"` toolbox would silently
 * auto-execute — the exact portable-fiction hazard AC2 retires. Refuse BEFORE
 * any credential-bearing provider/MCP request is issued (same placement
 * discipline as the S1b native_mcp refusal). `auto_execute` / absent (the
 * ratified `undefined` ⇒ `auto_execute` default) pass through untouched.
 */
function assertNoApprovalRequiredMcp(mcpServerTools: LlmMcpServerTool[]): void {
  const approvalRequired = mcpServerTools.filter((t) => t.approval === "approval_required");
  if (approvalRequired.length > 0) {
    throw new McpApprovalUnsupportedError(
      "anthropic",
      approvalRequired.map((t) => t.serverLabel),
    );
  }
}

// isContainerSkillsTool / assertNoFunctionToolSkillDelivery /
// buildContainerSkillsParam / CONTAINER_SKILLS_CODE_EXECUTION_ENTRY are the
// SDK-free, independently unit-tested standing-invariant helpers in
// ./anthropic-skill-tools.

// ---------------------------------------------------------------------------
// MCP function-tools bridge
// ---------------------------------------------------------------------------

/**
 * Fetch the MCP tool list from the Cinatra MCP server and convert each tool
 * to an LlmFunctionTool with an execute() that proxies calls back via JSON-RPC.
 * Returns an empty array if the MCP server is unreachable.
 */
async function fetchMcpToolsAsLlmFunctionTools(mcpTool: LlmMcpServerTool): Promise<LlmFunctionTool[]> {
  try {
    const listRes = await fetch(mcpTool.serverUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(mcpTool.headers ?? {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (!listRes.ok) return [];
    const listData = await listRes.json() as { result?: { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> } };
    // Honor the client-side `allowedTools` hint when mapping MCP tools to
    // Anthropic function tools. Without this, the function-tools bridge would
    // expose the FULL server surface even when the chat scoped the tool to a
    // delegated allowlist. Semantics: `null`/`undefined` = all server-listed
    // tools; `[]` = deny all; array = exact names only.
    const allowedTools = mcpTool.allowedTools;
    const isAllowedByClientConfig = (toolName: string): boolean => {
      if (allowedTools === null || allowedTools === undefined) return true;
      if (allowedTools.length === 0) return false;
      return allowedTools.includes(toolName);
    };
    const tools = (listData.result?.tools ?? []).filter((t) =>
      isAllowedByClientConfig(t.name),
    );
    return tools.map((t): LlmFunctionTool => ({
      name: t.name,
      description: t.description ?? t.name,
      parameters: (t.inputSchema as LlmToolParameterSchema) ?? { type: "object" as const, properties: {} },
      execute: async (args: Record<string, unknown>) => {
        const callRes = await fetch(mcpTool.serverUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(mcpTool.headers ?? {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: t.name, arguments: args } }),
        });
        if (!callRes.ok) return { error: `MCP call failed: ${callRes.status}` };
        const callData = await callRes.json() as { result?: unknown };
        return callData.result ?? {};
      },
    }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Tool translation
// ---------------------------------------------------------------------------

/** `web_fetch`: open the page at a given address (cinatra-ai/cinatra#7903). Read by its
 *  kind, so the connector also compiles against a host whose SDK does not know it yet. */
function isWebFetchTool(tool: LlmTool): boolean {
  return "type" in tool && (tool.type as string) === "web_fetch";
}

/**
 * Translate unified tools to Anthropic API format.
 * - LlmFunctionTool → standard Tool with input_schema
 * - LlmShellTool → ToolBash20250124 (native bash tool)
 * - LlmMcpServerTool → not natively supported yet, skipped
 */
function translateTools(tools: LlmTool[]): ToolUnion[] {
  const defs: ToolUnion[] = [];

  for (const t of tools) {
    if (isFunctionTool(t)) {
      defs.push({
        name: t.name,
        description: t.description,
        input_schema: t.parameters as Tool["input_schema"],
      });
    } else if (isShellTool(t)) {
      // Translate the local skill shell tool as a function tool.
      // The native bash_20250124 requires the computer-use beta header, which
      // conflicts with the mcp-client beta used for native MCP mode. Exposing
      // skill shell access as a function tool lets the app handle execution
      // locally without triggering a beta-mismatch API rejection.
      defs.push({
        name: "bash",
        description:
          "Run a read-only shell command (cat, head, or tail) to read files in the mounted skill directories." +
          (t.skills && t.skills.length > 0
            ? " Available skills: " + t.skills.map((s) => `'${s.path}/SKILL.md' — ${s.description}`).join("; ") + "."
            : ""),
        input_schema: {
          type: "object" as const,
          properties: {
            command: { type: "string", description: "The shell command (cat, head, or tail)" },
          },
          required: ["command"],
        },
      });
    } else if ("type" in t && t.type === "web_search") {
      // Translate the provider-neutral LlmWebSearchTool to Anthropic's native
      // web_search_20250305 shape. This tool is GA — no beta header required.
      defs.push({
        type: "web_search_20250305" as const,
        name: "web_search" as const,
      } as never);
    } else if (isWebFetchTool(t)) {
      // Anthropic's own tool that opens the page at an address the conversation holds;
      // its web search only searches. No beta header.
      // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool,
      // read on 2026-12-27.
      defs.push({ type: "web_fetch_20250910" as const, name: "web_fetch" as const });
    } else if (isContainerSkillsTool(t)) {
      // A container_skills tool contributes ONLY the code-execution tool entry
      // to the tools array. The skill references themselves go in the top-level
      // `container` request param (built by buildContainerSkillsParam), NEVER
      // as function tools.
      defs.push({ ...CONTAINER_SKILLS_CODE_EXECUTION_ENTRY } as never);
    } else if (isSandboxExecutionTool(t)) {
      // Exec-plane S2 (cinatra#1707): plain function tool with input_schema.
      // No carrier exists on the tool (it lives in the execute closure), so
      // nothing session-bound can be mis-emitted. Skill DELIVERY stays
      // container.skills (epic D7) — this tool is execution only.
      defs.push({
        name: SANDBOX_EXECUTE_TOOL_NAME,
        description: t.description,
        input_schema: {
          type: "object" as const,
          properties: {
            commands: {
              type: "array",
              items: { type: "string" },
              description: "Shell commands to execute in the sandbox, in order.",
            },
            timeout_ms: {
              type: "number",
              description: "Optional per-batch timeout in milliseconds.",
            },
          },
          required: ["commands"],
        },
      });
    }
    // MCP server tools: Anthropic may support MCP connectors in the future.
    // For now, MCP primitives must be registered as function tools for Claude.
  }

  return defs;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function mcpArguments(inputJson: string, input: unknown): Record<string, unknown> {
  if (inputJson) {
    try {
      const parsed = JSON.parse(inputJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Fall back to the start block.
    }
  }
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function mcpResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function truncateResult(result: string): string {
  return result.length > MAX_TOOL_RESULT_CHARS
    ? result.slice(0, MAX_TOOL_RESULT_CHARS) + "\n...[truncated]"
    : result;
}


/**
 * When prompt caching is enabled, wrap the system string in a TextBlockParam
 * with cache_control so Anthropic caches the system prompt between calls.
 * Falls back to plain string when caching is disabled or system is empty.
 */
function buildSystemParam(
  system: string,
  promptCachingEnabled: boolean,
): string | TextBlockParam[] {
  if (!promptCachingEnabled || !system) return system;
  return [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
}

async function executeTool(tool: LlmFunctionTool, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await tool.execute(args);
    return JSON.stringify(result);
  } catch (error) {
    // Control-flow signals (e.g. HitlPauseSignal, BudgetExceededSignal) must
    // propagate out of the LLM loop so agentic-execution.ts can handle them.
    // They are identified by .name rather than instanceof to avoid a circular
    // dependency between llm and agent-builder.
    if (
      error instanceof Error &&
      (error.name === "HitlPauseSignal" || error.name === "BudgetExceededSignal")
    ) {
      throw error;
    }
    return JSON.stringify({ error: error instanceof Error ? error.message : "Tool execution failed." });
  }
}

/** The request fields that depend on the model or the caller: output limit, effort, answer format. */
function modelSettings(
  resolvedModel: string,
  input: Pick<GenerateInput, "maxTokens" | "reasoningEffort" | "outputSchema">,
) {
  const effort = effortFor(resolvedModel, input.reasoningEffort);
  const outputConfig = {
    ...(effort ? { effort } : {}),
    ...(input.outputSchema
      ? { format: { type: "json_schema" as const, schema: acceptedOutputSchema(input.outputSchema) } }
      : {}),
  };
  return {
    max_tokens: outputLimitFor(resolvedModel, input.maxTokens),
    ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
  };
}

type MessagesClient = {
  create(body: never, options?: { signal: AbortSignal }): PromiseLike<unknown>;
  stream(body: never, options?: { signal: AbortSignal }): { finalMessage(): Promise<unknown> };
};

/** One whole answer. The SDK refuses a large output limit without streaming, so such an answer is streamed and collected. */
async function wholeMessage(
  messages: MessagesClient,
  body: { max_tokens: number },
  signal?: AbortSignal,
): Promise<Message> {
  const options = signal ? { signal } : undefined;
  return (await (body.max_tokens > MAX_UNSTREAMED_TOKENS
    ? messages.stream(body as never, options).finalMessage()
    : messages.create(body as never, options))) as Message;
}

/** The stop reasons of an answer that the model ended itself. A paused turn (`pause_turn`)
 *  goes on in the next step; as the last answer of a call it is unfinished. */
const REGULAR_STOP_REASONS: readonly string[] = ["end_turn", "stop_sequence", "tool_use"];

/** How the provider ended an answer, and why when it ended it early. */
function ending(message: unknown, inFormat = false): { status: string; incompleteReason: string | null } {
  const reason = (message as { stop_reason?: string | null } | undefined)?.stop_reason;
  // An answer in a JSON format that ends with a tool call has not come yet: the call was
  // the last step the caller allows.
  return reason && (!REGULAR_STOP_REASONS.includes(reason) || (inFormat && reason === "tool_use"))
    ? { status: "incomplete", incompleteReason: reason }
    : { status: "completed", incompleteReason: null };
}

/** Anthropic asks for a result of each call before it goes on. This one is for a tool of
 *  the caller that did not start, because the answer was stopped. */
function notStarted(toolUseId: string): ContentBlockParam {
  const error = "The answer was stopped. This tool did not run.";
  return { type: "tool_result", tool_use_id: toolUseId, is_error: true, content: JSON.stringify({ error }) };
}

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

function extractAnthropicUsage(response: unknown): LlmUsageData | undefined {
  const usage = (response as { usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  } }).usage;
  if (!usage) return undefined;
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Provider adapter
// ---------------------------------------------------------------------------

export function createAnthropicProviderAdapter(config: AnthropicConnectionConfig): LlmProviderAdapter {
  const client = createClient(config);
  const model = config.defaultModel || DECLARED_DEFAULT_CLAUDE_MODEL;
  // Default to native MCP: auth-token forwarding and loop correctness are
  // reliable on this path. Admins who explicitly
  // saved "function-tools" in the Claude connector administration will still use it.
  const mcpMode = config.mcpMode ?? "native";
  const promptCachingEnabled = config.promptCachingEnabled ?? false;

  const adapter: LlmProviderAdapter = {
    provider: "anthropic",
    defaultModel: model,

    // The attachment input this provider accepts, stated by the adapter so the
    // host needs no rule of its own (cinatra-ai/cinatra#5113). Plain data; a host
    // below SDK ABI 2.11.0 does not read it and applies its own, equal rules.
    attachmentInput: ANTHROPIC_ATTACHMENT_INPUT,

    // This adapter hands the tool `web_fetch` (open a page at a given address) to
    // its provider (cinatra-ai/cinatra#7903). The host refuses a call that offers
    // the tool to an adapter without this. Spread, so the connector also compiles
    // against a host whose SDK does not know the member yet.
    ...({ webFetch: true } as const),

    // -----------------------------------------------------------------------
    // generate — non-streaming, with optional multi-step tool loop
    // -----------------------------------------------------------------------
    async generate(input: GenerateInput): Promise<LlmResponse> {
      const resolvedModel = input.model || model;
      const maxSteps = input.maxSteps ?? 1;
      const logLabel = input.logLabel ?? "anthropic-generate";

      // Prepend prior conversation messages before the current prompt (resume support).
      const messages: MessageParam[] = [];
      if (input.messages && input.messages.length > 0) {
        for (const m of input.messages) {
          messages.push({ role: m.role, content: m.content });
        }
      }
      messages.push({
        role: "user",
        content: anthropicUserContent(
          input.prompt,
          input.resolvedAttachments,
        ) as MessageParam["content"],
      });

      // Fail closed: skills reach Anthropic ONLY via
      // container.skills. A shell/read_skill/bash skill tool here is a
      // structural invariant violation (covers every caller, seam or not).
      assertNoFunctionToolSkillDelivery(input.tools);

      // Pre-synced Custom Skills → top-level `container` param.
      const containerSkillsParam = buildContainerSkillsParam(input.tools);
      const hasContainerSkills = containerSkillsParam !== undefined;

      // Extract MCP server tools (if injected by registry) and build effective tool list
      const mcpServerTools = (input.tools?.filter(isMcpServerTool) ?? []) as LlmMcpServerTool[];
      // S2 (#1713 AC2): Anthropic cannot honour approval_required — fail
      // closed before any credential-bearing request.
      assertNoApprovalRequiredMcp(mcpServerTools);
      // First entry = cinatra self-MCP (preserved for fallback path).
      // By convention, the registry always injects cinatra self-MCP first.
      const mcpServerTool = mcpServerTools[0];
      const nonMcpTools = input.tools?.filter(t => !isMcpServerTool(t));

      let effectiveTools = nonMcpTools ?? [];

      // llm-providers S1 (#1712) — native_mcp fail-closed hardening (AC3),
      // made UNIVERSAL by cinatra#2776 item 3(b).
      // MUST precede the function-tools MCP fetch below: when the request pins
      // `capabilityRequired: "native_mcp"` and MCP server tools are present but
      // the connector is CONFIGURED for function-tools mode, there is no native
      // MCP path to take. Silently emulating MCP with function tools does NOT
      // satisfy native_mcp (the MCP Injection Rule) — so refuse BEFORE issuing
      // the credential-bearing `tools/list` request that would begin the
      // prohibited degradation.
      //
      // #2776: the container-skills exclusion (`!hasContainerSkills`) is GONE.
      // Built-in chat assistants normally carry container skills, so the
      // exclusion made those requests die on `AnthropicFunctionToolSkillError`
      // instead of the ruled `native_mcp_capability_required` — a different
      // error class for the same prohibited configuration. The native_mcp
      // refusal now takes precedence over the container-skills refusal below.
      // No effect when native_mcp is not required (the default) or when no MCP
      // tools are present — behavior-identical.
      assertNativeMcpCapabilitySatisfiable({
        capabilityRequired: readCapabilityRequired(input),
        mcpMode,
        mcpServerToolCount: mcpServerTools.length,
      });

      if (mcpServerTool && mcpMode === "function-tools") {
        const mcpFunctionTools = await fetchMcpToolsAsLlmFunctionTools(mcpServerTool);
        effectiveTools = [...mcpFunctionTools, ...effectiveTools];
      }

      // Native path: pass MCP server URLs directly via beta API.
      // A container_skills request MUST use the beta path too (it carries the
      // `container` param + skills beta stack).
      // mcpMode === "function-tools" cannot deliver container skills, so a
      // skill-bearing request with function-tools mode fails closed below.
      const useNativeMcp =
        (mcpServerTools.length > 0 && mcpMode === "native") ||
        (hasContainerSkills && mcpMode === "native");

      // Fail closed: container skills require the native beta path. If the
      // connector is pinned to function-tools mode, there is NO way to deliver
      // container.skills — refuse rather than silently drop the skills.
      if (hasContainerSkills && mcpMode === "function-tools") {
        throw new AnthropicFunctionToolSkillError(
          "container.skills request requires native MCP mode, but the Claude " +
            "connector is configured for function-tools mode",
        );
      }

      // The legacy shell→read_skill swap is removed.
      // Skills no longer reach Anthropic as shell/read_skill tools (the
      // fail-closed guard above rejects them; delivery is container.skills).
      // We still strip any non-skill shell tool when MCP is active — shell is
      // not a peer tool alongside native MCP — but inject NO function-tool
      // replacement (there is no skill to replace).
      if (mcpServerTools.length > 0) {
        effectiveTools = effectiveTools.filter(t => !isShellTool(t));
      }

      // Anthropic `document` parts require the
      // Files API beta + the beta client. Branch ONLY when documents are
      // present; every no-attachment / non-document request stays byte-
      // identical on the existing client.messages.* path.
      const needsFilesBeta = hasAnthropicDocuments(input.resolvedAttachments);
      let finalText: string | null = null;
      let response: Message | undefined;
      let nativeMcpFailed = false;

      if (useNativeMcp) {
        // ---------------------------------------------------------------------------
        // Native MCP path — uses client.beta.messages.create() with mcp_servers param
        // Anthropic executes mcp_tool_use blocks server-side — host only processes
        // standard tool_use blocks for any remaining function tools.
        // ---------------------------------------------------------------------------
        const nativeToolDefs = effectiveTools.length > 0 ? translateTools(effectiveTools) : undefined;
        // One mcp_toolset entry per registered MCP server — required by Anthropic
        // alongside the mcp_servers array entries.
        const mcpToolsetEntries = mcpServerTools.map((t) => ({
          type: "mcp_toolset" as const,
          mcp_server_name: t.serverLabel,
          // #1214 — honor the client-side `allowedTools` hint on the Anthropic
          // NATIVE MCP path. Under the connector's active beta
          // (`mcp-client-2025-11-20`) tool allowlisting lives on the
          // `mcp_toolset` entry via `default_config` + per-tool `configs`
          // (keyed by tool name), NOT on the server definition (that
          // `tool_configuration.allowed_tools` shape is the deprecated
          // `mcp-client-2025-04-04` form). Without this the native serializer
          // silently exposes the FULL server surface — the gap that would let
          // an in-admin CMS content-editor run reach the not-yet-rerouted
          // direct-REST CMS primitives on the Anthropic path. `null`/`undefined`
          // = unrestricted (omit; unchanged); an array pins the exact tool set
          // (deny-by-default + explicit per-tool enable).
          ...(t.allowedTools
            ? {
                default_config: { enabled: false },
                configs: Object.fromEntries(
                  t.allowedTools.map((name) => [name, { enabled: true }]),
                ),
              }
            : {}),
        }));
        const nativeTools = nativeToolDefs && nativeToolDefs.length > 0
          ? [...nativeToolDefs, ...mcpToolsetEntries]
          : [...mcpToolsetEntries];

        // Build multi-server mcp_servers array (cinatra self-MCP first, WP MCP after)
        const mcpServersArray = mcpServerTools.map((t) => ({
          name: t.serverLabel,
          type: "url" as const,
          url: t.serverUrl,
          // Strip the "Bearer " prefix — the Anthropic API prepends its own
          // "Bearer " before forwarding the token to the MCP server, so sending
          // a raw JWT here produces the correct single-prefix Authorization header.
          // For WP MCP (Basic auth), the header value starts with "Basic " not
          // "Bearer " — the regex leaves it untouched in that case, which is correct
          // (Anthropic forwards arbitrary header values for non-Bearer schemes).
          authorization_token: t.headers?.["Authorization"]?.replace(/^Bearer\s+/i, "") ?? null,
        }));

        // Stack the skills betas + attach the top-level `container` param when
        // container skills are present. Combine the container-skills beta stack
        // (which already includes FILES_API_BETA via CONTAINER_SKILLS_BETAS)
        // with attachment-driven FILES_API_BETA opt-in (`needsFilesBeta`).
        // Set-dedup keeps it clean when both code paths want FILES_API_BETA.
        const nativeBetas = Array.from(
          new Set(
            hasContainerSkills
              ? [MCP_CLIENT_BETA, ...CONTAINER_SKILLS_BETAS]
              : needsFilesBeta
                ? [MCP_CLIENT_BETA, FILES_API_BETA]
                : [MCP_CLIENT_BETA],
          ),
        );
        const containerParam = containerSkillsParam
          ? { container: containerSkillsParam }
          : {};

        for (let step = 0; step < maxSteps; step++) {
          const nativeRequestBody = {
            model: resolvedModel,
            system: buildSystemParam(input.system, promptCachingEnabled),
            messages,
            ...modelSettings(resolvedModel, input),
            tools: nativeTools,
            mcp_servers: mcpServersArray,
            ...containerParam,
            betas: nativeBetas,
          };
          // Redaction lives at the writer chokepoint (writeAnthropicLogFile
          // applies redactAuthorizationDeep, which fully replaces
          // authorization_token / Authorization values with "[REDACTED]").
          // Pass the raw body and let the writer redact.
          await writeAnthropicLogFile({ label: `${logLabel}-step-${step + 1}`, kind: "request", body: nativeRequestBody });

          let nativeResponse: Message;
          try {
            nativeResponse = await wholeMessage(client.beta.messages, nativeRequestBody, input.signal);
          } catch (apiError) {
            // When container skills are present the ONLY valid delivery is this
            // native beta path. The standard function-tools fallback has no
            // `container` param, so falling through would silently drop the
            // skills. Fail closed instead.
            if (hasContainerSkills) {
              throw apiError;
            }
            // Not found says nothing about native MCP: the provider does not offer the
            // model, or a file is gone. No other road can answer such a request.
            if ((apiError as { status?: unknown } | null)?.status === 404) {
              throw apiError;
            }
            // llm-providers S1 (#1712) — native_mcp fail-closed hardening (AC3).
            // When the request pins `capabilityRequired: "native_mcp"`, the
            // silent degrade to function-tools below would violate the declared
            // capability contract (function-tool emulation is not native MCP).
            // Fail closed instead. No effect when native_mcp is not required
            // (the default) — the existing fallback path is preserved verbatim.
            if (readCapabilityRequired(input) === NATIVE_MCP_CAPABILITY) {
              throw new NativeMcpCapabilityRequiredError("anthropic", apiError);
            }
            // Native MCP failed (e.g. beta not enabled on the account). Fall back to
            // function-tools mode so the caller still gets a response and usage is emitted.
            console.warn("[anthropic] native MCP beta.messages.create failed, falling back to function-tools:", withoutKey(apiError instanceof Error ? apiError.message : String(apiError), config.apiKey));
            nativeMcpFailed = true;
            break;
          }
          // Assign to outer response for usage extraction after the loop
          response = nativeResponse;

          await writeAnthropicLogFile({ label: `${logLabel}-step-${step + 1}`, kind: "response", body: nativeResponse });

          // Native MCP mode: Anthropic executes mcp_tool_use blocks server-side — host only processes standard tool_use blocks.
          const toolUseBlocks = nativeResponse.content.filter((b): b is ToolUseBlock => b.type === "tool_use");

          // In a JSON format never the text of an earlier step: it is not the answer.
          finalText = input.outputSchema ? jsonText(nativeResponse) : (allText(nativeResponse) ?? finalText);

          // Detect server-side MCP tool execution — these blocks need no host action.
          const mcpToolUseBlocks = (nativeResponse.content as Array<{ type: string }>).filter(
            (b) => b.type === "mcp_tool_use",
          );

          if (nativeResponse.stop_reason === "pause_turn") {
            // Anthropic paused a long-running turn (internal step limit reached).
            // Resend the accumulated messages; Anthropic resumes internally.
            messages.push({ role: "assistant", content: nativeResponse.content as ContentBlockParam[] });
            continue;
          }

          if (nativeResponse.stop_reason !== "tool_use" || (toolUseBlocks.length === 0 && mcpToolUseBlocks.length === 0)) {
            break;
          }

          if (toolUseBlocks.length === 0 && mcpToolUseBlocks.length > 0) {
            // Anthropic executed MCP tools server-side — no host action needed.
            // Append assistant turn and loop to receive the next response.
            messages.push({ role: "assistant", content: nativeResponse.content as ContentBlockParam[] });
            continue;
          }

          // toolUseBlocks.length > 0 — existing host tool execution block follows unchanged.
          messages.push({ role: "assistant", content: nativeResponse.content as ContentBlockParam[] });

          const toolResults: ContentBlockParam[] = [];
          for (const toolUse of toolUseBlocks) {
            const tool = effectiveTools.filter(isFunctionTool).find((t) => t.name === toolUse.name);
            const args = (toolUse.input as Record<string, unknown>) ?? {};
            let result: string;
            if (!tool && toolUse.name === SANDBOX_EXECUTE_TOOL_NAME) {
              // Exec-plane S2 (cinatra#1707): dispatch to the sandbox tool's
              // broker-bound executor (it is not an LlmFunctionTool, so the
              // generic lookup above can never find it).
              result = await executeSandboxToolUse(effectiveTools, args);
            } else if (!tool && toolUse.name === "bash") {
              // Route bash calls to the local skill shell tool (translated as a function tool).
              const shellTool = findShellTool(effectiveTools);
              if (shellTool) {
                const command = typeof args.command === "string" ? args.command : "";
                const outputs = await shellTool.execute({ commands: [command], timeoutMs: null, maxOutputLength: null });
                const output = outputs[0];
                result = output
                  ? `${output.stdout}${output.stderr ? `\nstderr: ${output.stderr}` : ""}`
                  : "No output";
              } else {
                result = JSON.stringify({ error: "Unknown tool: bash" });
              }
            } else {
              result = tool
                ? await executeTool(tool, args)
                : JSON.stringify({ error: `Unknown tool: ${toolUse.name}` });
            }

            toolResults.push({
              type: "tool_result" as const,
              tool_use_id: toolUse.id,
              content: truncateResult(result),
            } as ContentBlockParam);
          }

          messages.push({ role: "user", content: toolResults });
        }
      }

      if (!useNativeMcp || nativeMcpFailed) {
        // The standard path has no `container` param. A container-skills
        // request must never reach it (the guards above route it to the native
        // beta path or fail closed). Defensive belt-and-braces: refuse rather
        // than silently drop the skills.
        if (hasContainerSkills) {
          throw new AnthropicFunctionToolSkillError(
            "container.skills request unexpectedly reached the standard " +
              "(no-container) Messages path — refusing to drop skills",
          );
        }
        if (nativeMcpFailed) {
          // Reset conversation state for the function-tools fallback.
          messages.splice(0, messages.length, {
            role: "user",
            content: anthropicUserContent(
              input.prompt,
              input.resolvedAttachments,
            ) as MessageParam["content"],
          });
          finalText = null;
          response = undefined;
          // Function-tools fallback (when native MCP beta fails) — only the
          // FIRST MCP server (cinatra self-MCP) is converted to function tools.
          // External MCP servers require native MCP and are silently dropped on
          // this fallback path. This is acceptable because the fallback is rare
          // (only when the Anthropic MCP beta is unavailable on the account).
          if (mcpServerTool) {
            const mcpFunctionTools = await fetchMcpToolsAsLlmFunctionTools(mcpServerTool);
            if (mcpFunctionTools.length === 0) {
              // Tier 2 also failed — MCP server unreachable for function-tools fetch.
              console.warn("[anthropic] function-tools MCP fetch returned 0 tools, falling back to shell-only");
            }
            effectiveTools = [...mcpFunctionTools, ...(nonMcpTools ?? [])];
            // Strip shell tool only if MCP function tools were actually fetched —
            // when mcpFunctionTools is empty, shell is the last-resort fallback.
            if (mcpFunctionTools.length > 0) {
              effectiveTools = effectiveTools.filter(t => !isShellTool(t));
            }
          }
        }

        // ---------------------------------------------------------------------------
        // Standard path — function-tools mode (default) or no MCP tool
        // ---------------------------------------------------------------------------
        const toolDefs = effectiveTools.length > 0 ? translateTools(effectiveTools) : undefined;

        for (let step = 0; step < maxSteps; step++) {
          const nnParams = {
            model: resolvedModel,
            system: buildSystemParam(input.system, promptCachingEnabled),
            messages,
            ...modelSettings(resolvedModel, input),
            ...(toolDefs && toolDefs.length > 0 ? { tools: toolDefs } : {}),
          };
          // Log the EXACT object sent — `betas` appears in the request log IFF
          // it is actually sent: documents need the beta client and the Files API beta.
          const sent = needsFilesBeta ? { ...nnParams, betas: [FILES_API_BETA] } : nnParams;
          await writeAnthropicLogFile({ label: `${logLabel}-step-${step + 1}`, kind: "request", body: sent });
          response = await wholeMessage(
            needsFilesBeta ? client.beta.messages : client.messages,
            sent,
            input.signal,
          );

          await writeAnthropicLogFile({ label: `${logLabel}-step-${step + 1}`, kind: "response", body: response });

          // Only process standard tool_use blocks — mcp_tool_use blocks (native mode) are handled server-side by Anthropic.
          const toolUseBlocks = response.content.filter((b): b is ToolUseBlock => b.type === "tool_use");

          // In a JSON format never the text of an earlier step: it is not the answer.
          finalText = input.outputSchema ? jsonText(response) : (allText(response) ?? finalText);

          if (response.stop_reason === "pause_turn") {
            // Anthropic paused a long-running turn (e.g. mid-web-search step).
            // Resend the accumulated messages; Anthropic resumes internally.
            messages.push({ role: "assistant", content: response.content as ContentBlockParam[] });
            continue;
          }

          if (response.stop_reason !== "tool_use" || toolUseBlocks.length === 0) {
            break;
          }

          // Add assistant message with tool use
          messages.push({ role: "assistant", content: response.content as ContentBlockParam[] });

          // Execute tools and add results
          const toolResults: ContentBlockParam[] = [];
          for (const toolUse of toolUseBlocks) {
            const tool = effectiveTools.filter(isFunctionTool).find((t) => t.name === toolUse.name);
            const args = (toolUse.input as Record<string, unknown>) ?? {};
            let result: string;
            if (!tool && toolUse.name === SANDBOX_EXECUTE_TOOL_NAME) {
              // Exec-plane S2 (cinatra#1707): dispatch to the sandbox tool's
              // broker-bound executor (it is not an LlmFunctionTool, so the
              // generic lookup above can never find it).
              result = await executeSandboxToolUse(effectiveTools, args);
            } else if (!tool && toolUse.name === "bash") {
              // Route bash calls to the local skill shell tool (translated as a function tool).
              const shellTool = findShellTool(effectiveTools);
              if (shellTool) {
                const command = typeof args.command === "string" ? args.command : "";
                const outputs = await shellTool.execute({ commands: [command], timeoutMs: null, maxOutputLength: null });
                const output = outputs[0];
                result = output
                  ? `${output.stdout}${output.stderr ? `\nstderr: ${output.stderr}` : ""}`
                  : "No output";
              } else {
                result = JSON.stringify({ error: "Unknown tool: bash" });
              }
            } else {
              result = tool
                ? await executeTool(tool, args)
                : JSON.stringify({ error: `Unknown tool: ${toolUse.name}` });
            }

            toolResults.push({
              type: "tool_result" as const,
              tool_use_id: toolUse.id,
              content: truncateResult(result),
            } as ContentBlockParam);
          }

          messages.push({ role: "user", content: toolResults });
        }
      }

      return {
        text: finalText,
        ...ending(response, input.outputSchema !== undefined),
        rawBody: JSON.stringify({ text: finalText }),
        usage: extractAnthropicUsage(response),
        model: (response as { model?: string } | undefined)?.model ?? undefined,
      };
    },

    // -----------------------------------------------------------------------
    // stream — streaming with multi-step tool loop
    // -----------------------------------------------------------------------
    async stream(input: StreamInput): Promise<void> {
      const resolvedModel = input.model || model;
      const maxSteps = input.maxSteps ?? 6;
      const logLabel = input.logLabel ?? "anthropic-stream";

      // Per-message resolved parts via the single source of truth (own
      // resolvedAttachments; request-level fallback only on the last user turn
      // that carried none).
      // Byte-identical when no parts apply.
      const streamEff = resolvedAttachmentsPerMessage(
        input.messages,
        input.resolvedAttachments,
      );
      const messages: MessageParam[] = input.messages.map((m, i) => ({
        role: m.role as "user" | "assistant",
        content:
          m.role === "user" && streamEff[i]
            ? (anthropicUserContent(
                m.content,
                streamEff[i],
              ) as MessageParam["content"])
            : m.content,
      }));

      // Fail closed: no shell/read_skill/bash skill
      // tool may reach Anthropic. Chat + widget paths are stream-based, so
      // this guard is essential here too.
      assertNoFunctionToolSkillDelivery(input.tools);

      // Pre-synced Custom Skills → top-level `container` param.
      const streamContainerSkillsParam = buildContainerSkillsParam(input.tools);
      const streamHasContainerSkills = streamContainerSkillsParam !== undefined;

      // Files-API-beta gate is true exactly when document parts reach ANY
      // emitted turn. Folded into `streamBetas` below so the container-skills
      // path (which already includes FILES_API_BETA via CONTAINER_SKILLS_BETAS)
      // and the non-container path both get the beta when attachments need it.
      // Set-dedup keeps the union clean.
      const streamNeedsFilesBeta = streamEff.some((p) =>
        hasAnthropicDocuments(p),
      );

      // Extract MCP server tools (if injected by registry) and build effective tool list
      const streamMcpServerTools = (input.tools?.filter(isMcpServerTool) ?? []) as LlmMcpServerTool[];
      // S2 (#1713 AC2): Anthropic cannot honour approval_required — fail
      // closed before any credential-bearing request.
      assertNoApprovalRequiredMcp(streamMcpServerTools);
      // First entry = cinatra self-MCP (preserved for fallback path and shell-tool strip check).
      const streamMcpServerTool = streamMcpServerTools[0];
      const streamNonMcpTools = input.tools?.filter(t => !isMcpServerTool(t));

      // cinatra#2776 item 3(a) — the STREAM-side native_mcp fail-closed guard.
      //
      // Before #2776 `stream()` had NO capabilityRequired check whatsoever: a
      // `function-tools`-configured connector went straight to
      // `fetchMcpToolsAsLlmFunctionTools` below and flattened the self-MCP
      // catalog into inline `input_schema` tools — on the very path browser
      // chat and the widget use. The guard MUST stay here: before the
      // credential-bearing `tools/list` fetch, and before the container-skills
      // refusal, so the ruled `native_mcp_capability_required` is the error
      // class on every surface (item 3(b)).
      //
      // `capabilityRequired` is read defensively — the host ABI adds it to
      // `StreamInput` in the host phase of #2776, and this connector must work
      // against an old host too.
      assertNativeMcpCapabilitySatisfiable({
        capabilityRequired: readCapabilityRequired(input),
        mcpMode,
        mcpServerToolCount: streamMcpServerTools.length,
      });

      // Fail closed: container skills require the native beta path.
      if (streamHasContainerSkills && mcpMode === "function-tools") {
        throw new AnthropicFunctionToolSkillError(
          "container.skills stream request requires native MCP mode, but the " +
            "Claude connector is configured for function-tools mode",
        );
      }

      const answer = answerUntilStop(input);
      if (answer.stopped()) return input.onError(stoppedError());

      let streamEffectiveTools = streamNonMcpTools ?? [];
      // The flattening bridge. Reachable ONLY in explicitly configured
      // function-tools mode AND only when the request did not pin native_mcp
      // (the guard above already refused that combination) — cinatra#2776
      // item 3(d): there is no path from a native_mcp stream to function tools.
      if (streamMcpServerTool && mcpMode === "function-tools") {
        const mcpFunctionTools = await fetchMcpToolsAsLlmFunctionTools(streamMcpServerTool);
        streamEffectiveTools = [...mcpFunctionTools, ...streamEffectiveTools];
      }
      // The legacy shell→read_skill swap is removed. Strip any non-skill shell
      // tool when MCP is active (shell is not a peer alongside native MCP) but
      // inject NO function-tool replacement.
      if (streamMcpServerTools.length > 0) {
        streamEffectiveTools = streamEffectiveTools.filter(t => !isShellTool(t));
      }

      // cinatra#2776 item 3(c) — native-MCP streams go through the beta stream
      // WHENEVER native mode has MCP servers, with or without container skills.
      //
      // The previous scoping (container-skills only) meant a native-mode stream
      // carrying self-MCP but no container skills took the GA
      // `client.messages.stream` path, which has no `mcp_servers` param at all:
      // the self-MCP catalog was silently DROPPED from the request rather than
      // sent as the one hosted MCP reference. Neither shape is acceptable —
      // the catalog must reach the model as `mcp_servers[]` + `mcp_toolset`,
      // never as flattened inline function tools and never not at all. The
      // beta-stream continuation handling below (pause_turn / server-side
      // mcp_tool_use turns) therefore now covers every native-MCP stream.
      const streamUseNativeBeta =
        mcpMode === "native" &&
        (streamHasContainerSkills || streamMcpServerTools.length > 0);
      const streamMcpToolsetEntries = streamMcpServerTools.map((t) => ({
        type: "mcp_toolset" as const,
        mcp_server_name: t.serverLabel,
        // #1214 — mirror the generate-path fix on the stream path: pin the
        // allowlist on the `mcp_toolset` entry (active `mcp-client-2025-11-20`
        // shape) so the native stream serializer does not silently drop the
        // client-side `allowedTools` hint.
        ...(t.allowedTools
          ? {
              default_config: { enabled: false },
              configs: Object.fromEntries(
                t.allowedTools.map((name) => [name, { enabled: true }]),
              ),
            }
          : {}),
      }));
      const streamMcpServersArray = streamMcpServerTools.map((t) => ({
        name: t.serverLabel,
        type: "url" as const,
        url: t.serverUrl,
        authorization_token:
          t.headers?.["Authorization"]?.replace(/^Bearer\s+/i, "") ?? null,
      }));
      // Mirror the generate-path `nativeBetas` resolution — fold
      // `streamNeedsFilesBeta` into the non-container case; container case
      // already includes FILES_API_BETA via CONTAINER_SKILLS_BETAS; Set-dedup
      // is the union safety net.
      const streamBetas = Array.from(
        new Set(
          streamHasContainerSkills
            ? [MCP_CLIENT_BETA, ...CONTAINER_SKILLS_BETAS]
            : streamNeedsFilesBeta
              ? [MCP_CLIENT_BETA, FILES_API_BETA]
              : [MCP_CLIENT_BETA],
        ),
      );
      const streamContainerParam = streamContainerSkillsParam
        ? { container: streamContainerSkillsParam }
        : {};

      const baseToolDefs = streamEffectiveTools.length > 0 ? translateTools(streamEffectiveTools) : undefined;
      // GA path keeps the strict ToolUnion[] type; beta path appends the
      // mcp_toolset entries (only valid on the beta endpoint) and is cast at
      // the call site (same `as never` discipline as generate's native path).
      const gaToolDefs = baseToolDefs;
      const betaToolDefs = [...(baseToolDefs ?? []), ...streamMcpToolsetEntries];

      // A server-side result can arrive in a later step.
      const pendingMcpCalls = new Map<string, {
        name: string;
        serverLabel: string;
        input: unknown;
        inputJson: string;
      }>();
      const reportedMcpIds = new Set<string>();
      const stop = streamStop(input.signal);
      const endStopped = (message: unknown) => {
        const usage = extractAnthropicUsage(message);
        if (usage) input.onUsageData?.(usage);
        input.onError(stoppedError());
      };

      for (let step = 0; step < maxSteps; step++) {
        answer.onStepStart(step + 1);

        // `streamUseNativeBeta` is the comprehensive routing:
        // beta-stream-with-container-skills OR GA-stream. Document attachments
        // are covered by:
        //   (a) container path: FILES_API_BETA is already in CONTAINER_SKILLS_BETAS;
        //   (b) non-container, documents-present path: `streamNeedsFilesBeta`
        //       upgrades the GA path → beta-stream via the conditional below.
        // The beta-stream client accepts requests without mcp_servers/container,
        // so non-container document-stream is just a regular beta call with
        // FILES_API_BETA. Set-dedup in `streamBetas` keeps it clean.
        const streamUseBetaForDocs = !streamUseNativeBeta && streamNeedsFilesBeta;
        const streamToolDefs = streamUseNativeBeta ? betaToolDefs : gaToolDefs;
        const streamBody = {
          model: resolvedModel,
          system: buildSystemParam(input.system, promptCachingEnabled),
          messages,
          ...modelSettings(resolvedModel, { maxTokens: input.maxTokens, reasoningEffort: input.reasoningEffort }),
          ...(streamToolDefs && streamToolDefs.length > 0 ? { tools: streamToolDefs } : {}),
          ...(streamUseNativeBeta ? { mcp_servers: streamMcpServersArray, ...streamContainerParam } : {}),
          ...(streamUseNativeBeta || streamUseBetaForDocs ? { betas: streamBetas } : {}),
        };
        await writeAnthropicLogFile({
          label: `${logLabel}-step-${step + 1}`,
          kind: "request",
          body: streamBody,
        });

        // Container skills / native MCP require the beta stream endpoint with
        // mcp_servers + container + skills betas. If document attachments are
        // present, still use the beta endpoint to carry the Files-API beta
        // header; else use the GA messages.stream path.
        const stream =
          streamUseNativeBeta || streamUseBetaForDocs
            ? client.beta.messages.stream(streamBody as never)
            : client.messages.stream(streamBody as never);
        const release = stop.follow(stream);

        // Track tool use blocks being built during streaming
        const pendingToolUses: Array<{
          id: string;
          name: string;
          inputJson: string;
        }> = [];
        let currentTool: { inputJson: string } | undefined;
        let currentMcpId: string | undefined;
        let finalMessage: Awaited<ReturnType<typeof stream.finalMessage>>;

        try {
          for await (const event of stream as AsyncIterable<RawMessageStreamEvent>) {
            switch (event.type) {
              case "content_block_start": {
                currentTool = undefined;
                currentMcpId = undefined;
                const block = event.content_block as {
                  type: string;
                  id?: string;
                  name?: string;
                  server_name?: string;
                  input?: unknown;
                  tool_use_id?: string;
                  content?: unknown;
                };
                if (block.type === "tool_use" && block.id) {
                  const tool = { id: block.id, name: block.name ?? "", inputJson: "" };
                  pendingToolUses.push(tool);
                  currentTool = tool;
                } else if (block.type === "mcp_tool_use" && block.id && !reportedMcpIds.has(block.id)) {
                  const call = {
                    name: block.name ?? "",
                    serverLabel: block.server_name ?? "",
                    input: block.input,
                    inputJson: "",
                  };
                  pendingMcpCalls.set(block.id, call);
                  currentMcpId = block.id;
                  currentTool = call;
                } else if (block.type === "mcp_tool_result" && block.tool_use_id) {
                  const id = block.tool_use_id;
                  const call = pendingMcpCalls.get(id);
                  if (!call) break;
                  pendingMcpCalls.delete(id);
                  reportedMcpIds.add(id);
                  const tool = { id, name: call.name, serverLabel: call.serverLabel };
                  input.onToolCall({ ...tool, arguments: mcpArguments(call.inputJson, call.input) });
                  input.onToolResult({ ...tool, result: mcpResultText(block.content) });
                  stop.callEnded(id);
                }
                break;
              }

              case "content_block_delta": {
                const delta = event.delta as { type: string; text?: string; partial_json?: string };
                if (delta.type === "text_delta" && delta.text) {
                  answer.onTextDelta(delta.text);
                } else if (delta.type === "input_json_delta" && delta.partial_json) {
                  if (currentTool) currentTool.inputJson += delta.partial_json;
                }
                break;
              }

              case "content_block_stop":
                if (currentMcpId) stop.callBegan(currentMcpId);
                currentMcpId = undefined;
                currentTool = undefined;
                break;
            }
          }
          finalMessage = await stream.finalMessage();
        } catch (error) {
          input.onError(error instanceof Error ? error : new Error("Anthropic stream failed"));
          break;
        } finally {
          release();
        }

        await writeAnthropicLogFile({
          label: `${logLabel}-step-${step + 1}`,
          kind: "response",
          body: { stop_reason: finalMessage.stop_reason, content: finalMessage.content },
        });

        answer.onStepEnd(step + 1);

        // The response was complete before the stop could end it. Only an open call goes on:
        // its result comes in the next step. No tool of the caller starts any more.
        if (answer.stopped()) {
          const reason = finalMessage.stop_reason;
          if (!stop.isWaiting() || step + 1 >= maxSteps || (reason !== "pause_turn" && reason !== "tool_use")) {
            endStopped(finalMessage);
            break;
          }
          messages.push({ role: "assistant", content: finalMessage.content as ContentBlockParam[] });
          if (reason === "tool_use" && pendingToolUses.length > 0) {
            messages.push({ role: "user", content: pendingToolUses.map((tool) => notStarted(tool.id)) });
          }
          continue;
        }

        // A paused turn (a long web search or code execution) goes on in the next step:
        // the accumulated messages go back, and Anthropic resumes.
        if (finalMessage.stop_reason === "pause_turn" && step + 1 < maxSteps) {
          messages.push({ role: "assistant", content: finalMessage.content as ContentBlockParam[] });
          continue;
        }

        // The answer was cut off or refused, or its turn is still paused after the last
        // step: the caller hears it as an error, because a stream has no other way to say so.
        const { incompleteReason } = ending(finalMessage);
        if (incompleteReason !== null) {
          const usage = extractAnthropicUsage(finalMessage);
          if (usage) input.onUsageData?.(usage);
          input.onError(new Error(`Anthropic ended the answer before it was complete (${incompleteReason}).`));
          break;
        }

        // The container-skills beta-stream path can trigger server-side
        // activity (mcp_tool_use blocks). Mirror generate's native-path continuation so the stream does
        // not stop before the final answer.
        if (streamUseNativeBeta) {
          const mcpToolUseBlocks = (finalMessage.content as Array<{ type: string }>).filter(
            (b) => b.type === "mcp_tool_use",
          );
          if (
            finalMessage.stop_reason === "tool_use" &&
            pendingToolUses.length === 0 &&
            mcpToolUseBlocks.length > 0
          ) {
            // Server-side MCP executed AND the model wants to continue
            // (stop_reason === "tool_use") — no host action; append the
            // assistant turn and loop. Gating on stop_reason matches
            // generate's native path: a TERMINAL response that merely
            // contains mcp_tool_use blocks must NOT be replayed (that would
            // loop to maxSteps and duplicate streamed output).
            messages.push({
              role: "assistant",
              content: finalMessage.content as ContentBlockParam[],
            });
            continue;
          }
        }

        // Check if model wants to use tools
        if (finalMessage.stop_reason !== "tool_use" || pendingToolUses.length === 0) {
          if (input.onUsageData) {
            const usage = extractAnthropicUsage(finalMessage);
            if (usage) input.onUsageData(usage);
          }
          break;
        }

        // Add assistant message to conversation
        messages.push({ role: "assistant", content: finalMessage.content as ContentBlockParam[] });

        // Execute tools and add results
        const toolResults: ContentBlockParam[] = [];
        for (const tu of pendingToolUses) {
          if (answer.stopped()) {
            toolResults.push(notStarted(tu.id));
            continue;
          }
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tu.inputJson || "{}");
          } catch {
            // Use empty args
          }

          // Resolve the function tool by direct name match — primitive names use
          // underscore separators and pass through without transformation.
          const tool = tu.name !== "bash"
            ? streamEffectiveTools.filter(isFunctionTool).find((t) => t.name === tu.name)
            : undefined;
          const originalName = tool?.name ?? tu.name;

          const toolCallEvent: LlmToolCall = {
            id: tu.id,
            name: originalName,
            arguments: args,
          };
          input.onToolCall(toolCallEvent);

          // Exec-plane S2 (cinatra#1707): dispatch sandbox_execute to the
          // sandbox tool's broker-bound executor (not an LlmFunctionTool, so
          // the name-match lookup above never resolves it).
          if (tu.name === SANDBOX_EXECUTE_TOOL_NAME && !tool) {
            const sandboxResult = truncateResult(
              await executeSandboxToolUse(streamEffectiveTools, args),
            );
            input.onToolResult({
              id: tu.id,
              name: SANDBOX_EXECUTE_TOOL_NAME,
              result: sandboxResult,
            });
            toolResults.push({
              type: "tool_result" as const,
              tool_use_id: tu.id,
              content: sandboxResult,
            } as ContentBlockParam);
            continue;
          }

          // Handle native bash tool calls via the shell tool
          if (tu.name === "bash") {
            const shellTool = findShellTool(streamEffectiveTools);
            const command = typeof args.command === "string" ? args.command : "";

            if (shellTool && command) {
              const outputs = await shellTool.execute({
                commands: [command],
                timeoutMs: null,
                maxOutputLength: null,
              });

              const output = outputs[0];
              const resultSummary = output
                ? `${output.stdout}${output.stderr ? `\nstderr: ${output.stderr}` : ""}`
                : "No output";

              input.onToolResult({
                id: tu.id,
                name: "bash",
                result: truncateResult(resultSummary),
              });

              toolResults.push({
                type: "tool_result" as const,
                tool_use_id: tu.id,
                content: truncateResult(resultSummary),
              } as ContentBlockParam);
              continue;
            }
          }

          // Regular function tool execution
          const result = tool
            ? await executeTool(tool, args)
            : JSON.stringify({ error: `Unknown tool: ${tu.name}` });

          const truncated = truncateResult(result);

          input.onToolResult({
            id: tu.id,
            name: originalName,
            result: truncated,
          });

          toolResults.push({
            type: "tool_result" as const,
            tool_use_id: tu.id,
            content: truncated,
          } as ContentBlockParam);
        }

        messages.push({ role: "user", content: toolResults });

        // A stop while a tool of the caller ran: the tool is finished, and only an open call
        // of Anthropic still goes on.
        if (answer.stopped() && (!stop.isWaiting() || step + 1 >= maxSteps)) {
          endStopped(finalMessage);
          break;
        }
      }
    },

    // -----------------------------------------------------------------------
    // generateWithFileInput — send file as document content block via Files API
    // -----------------------------------------------------------------------
    async generateWithFileInput(input: FileInputGenerateInput): Promise<LlmResponse> {
      const resolvedModel = input.model || model;
      const logLabel = input.logLabel ?? "anthropic-file-input";

      const documentBlock = {
        type: "document" as const,
        source: { type: "file" as const, file_id: input.fileId },
      };

      const requestBody = {
        model: resolvedModel,
        system: input.system,
        messages: [
          {
            role: "user" as const,
            content: [
              documentBlock,
              { type: "text" as const, text: input.prompt },
            ],
          },
        ],
        ...modelSettings(resolvedModel, input),
        betas: [FILES_API_BETA],
      };

      await writeAnthropicLogFile({ label: logLabel, kind: "request", body: requestBody });

      const response = await wholeMessage(client.beta.messages, requestBody);

      await writeAnthropicLogFile({ label: logLabel, kind: "response", body: response });

      return {
        text: input.outputSchema ? jsonText(response) : allText(response),
        ...ending(response),
        rawBody: JSON.stringify(response),
        usage: extractAnthropicUsage(response),
        model: (response as { model?: string } | undefined)?.model ?? undefined,
      };
    },
    // -----------------------------------------------------------------------
    // uploadFile — upload a file via Anthropic Files API
    // -----------------------------------------------------------------------
    async uploadFile(input: UploadFileInput): Promise<LlmFileReference> {
      const file = new File([new Uint8Array(input.content)], input.filename, { type: input.mimeType });
      const uploaded = await client.beta.files
        .upload({
          file,
          betas: [FILES_API_BETA],
        });
      return { id: uploaded.id, provider: "anthropic" };
    },
    // -----------------------------------------------------------------------
    // deleteFile — delete an uploaded file
    // -----------------------------------------------------------------------
    async deleteFile(fileRef: LlmFileReference): Promise<void> {
      if (fileRef.provider !== "anthropic") return;
      await client.beta.files.delete(fileRef.id, { betas: [FILES_API_BETA] }).catch(() => {
        // Silently ignore deletion failures (file may already be gone)
      });
    },
    // -----------------------------------------------------------------------
    // listModels — list available Anthropic models
    // -----------------------------------------------------------------------
    async listModels(): Promise<string[]> {
      // Through the one read of the list that everybody shares.
      return (await listModels(config.apiKey)).map(({ id }) => id).sort((a, b) => a.localeCompare(b));
    },
    // -----------------------------------------------------------------------
    // Batch API v1 stubs — UNCHANGED (cinatra#2396).
    //
    // v1 is OpenAI-canonical (JSONL input FILE, `/v1/chat/completions` bodies,
    // OpenAI status strings, results by FILE id). Anthropic implements none of
    // that, so these keep throwing exactly as shipped. They are deliberately
    // NOT re-pointed at Message Batches: doing so would silently accept
    // OpenAI-shaped bodies this provider cannot execute. The neutral surface
    // below is the migration path, and core prefers it whenever it is present.
    // -----------------------------------------------------------------------
    async submitBatch() { throw new BatchNotSupportedError("anthropic"); },
    async retrieveBatch() { throw new BatchNotSupportedError("anthropic"); },
    async downloadBatchResults() { throw new BatchNotSupportedError("anthropic"); },
    async cancelBatch() { throw new BatchNotSupportedError("anthropic"); },

    // -----------------------------------------------------------------------
    // Batch API v2 — the provider-NEUTRAL surface, over Message Batches.
    //
    // `version: 2 as const` is written literally rather than value-imported
    // from the SDK leaf: under old-host/new-connector skew the host-resolved
    // `@cinatra-ai/sdk-extensions` may predate the constant, and a runtime
    // import would fail to resolve. The TYPE still pins it (the surface is
    // typed `LlmBatchV2Surface`), so drift is a compile error.
    //
    // No file ids anywhere on this path: submit is INLINE, results are read by
    // BATCH id, and both outcome streams arrive in the one results stream.
    // -----------------------------------------------------------------------
    batchV2: {
      version: 2 as const,

      async submit(input: LlmBatchV2SubmitInput): Promise<LlmBatchV2SubmitResult> {
        // The rows come back in any order and are told apart by this id alone.
        const ids = new Set<string>();
        for (const { customId } of input.requests) {
          if (ids.has(customId)) throw new Error(`Two batch requests have the same id "${customId}".`);
          ids.add(customId);
        }
        // `input.metadata` is intentionally dropped: Message Batches has no
        // metadata slot, and the contract documents metadata as best-effort.
        // Silently inventing a place to stash it (a system-prompt preamble, a
        // custom_id prefix) would corrupt the request the caller described.
        const requests = input.requests.map((request) =>
          toAnthropicBatchRequest(request, model),
        );
        await writeAnthropicLogFile({
          label: "anthropic-batch-submit",
          kind: "request",
          body: { request_count: requests.length },
        });
        const batch = await client.messages.batches.create({ requests });
        return {
          batchId: batch.id,
          status: toNeutralBatchStatus(batch.processing_status),
        };
      },

      async retrieve(batchId: string): Promise<LlmBatchV2State> {
        return toNeutralBatchState(await client.messages.batches.retrieve(batchId));
      },

      async download(batchId: string): Promise<LlmBatchV2Outcome[]> {
        // Retrieve FIRST. `results()` is only valid once processing ended (the
        // batch carries no `results_url` before that), and a caller asking too
        // early deserves the recognisable "not ready" sentinel rather than the
        // SDK's own 404 — or, worse, an empty array indistinguishable from "the
        // batch ended and produced nothing".
        const batch = await client.messages.batches.retrieve(batchId);
        const status = toNeutralBatchStatus(batch.processing_status);
        if (status !== "ended") {
          throw new BatchResultsNotReadyError("anthropic", batchId, status);
        }
        const outcomes: LlmBatchV2Outcome[] = [];
        // The results stream is a JSONL decoder — async-iterated, never buffered
        // as one string, so a large batch does not have to fit in memory twice.
        for await (const row of await client.messages.batches.results(batchId)) {
          outcomes.push(toNeutralOutcome(row));
        }
        return outcomes;
      },

      async cancel(batchId: string): Promise<LlmBatchV2State> {
        return toNeutralBatchState(await client.messages.batches.cancel(batchId));
      },
    },
  };
  // The one place through which an error of the provider reaches a caller.
  return guardExits(adapter, config.apiKey);
}
