import type { SessionConfig, Tool, ToolResultObject } from "@github/copilot-sdk";
import type { CopilotConfig } from "../../config.ts";
import type { ToolResultContent } from "../conversation.ts";
import { classifyFailure as classify } from "../failure.ts";
import type { ToolResult } from "../pendingTools.ts";
import type { SessionSpec } from "../session.ts";
import type { TurnFailure } from "../types.ts";

const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant.";

const TOOL_RULES =
  "You have no shell, no filesystem and no other agents. Act only through the functions the user's " +
  "environment provides to you, and answer directly when no function is needed.";

/** `errorType` values Copilot reports that mean the plan or a rate limit stopped the turn. */
const RATE_LIMIT_TYPES = new Set(["rate_limit", "quota"]);
const AUTH_TYPES = new Set(["authentication", "authorization"]);

/** Decides whether a failed Copilot turn says the plan is used up or the login is gone. */
export function classifyCopilotFailure(
  errorType: string | undefined,
  message: string,
): TurnFailure | undefined {
  const code =
    errorType !== undefined && RATE_LIMIT_TYPES.has(errorType) ? "rate_limit" : errorType;
  return classify(code, message, { authCodes: AUTH_TYPES });
}

export interface ToolInvocationLike {
  toolCallId: string;
  toolName: string;
  arguments: unknown;
}

/**
 * The Copilot session conduit asks for: the client's tools and nothing else,
 * every permission request refused, and none of the user's own Copilot config.
 * Copilot is only a model here; the client owns every tool.
 */
export function buildSessionConfig(
  spec: SessionSpec,
  config: CopilotConfig,
  aliases: ReadonlyMap<string, string>,
  onToolCall: (invocation: ToolInvocationLike) => Promise<ToolResultObject>,
): SessionConfig {
  const tools: Tool[] = spec.tools.map((t) => ({
    name: aliases.get(t.function.name) ?? t.function.name,
    description: t.function.description ?? "",
    parameters: normalizeSchema(t.function.parameters),
    // A client tool may share a name with one of Copilot's own; the client's always wins.
    overridesBuiltInTool: true,
    skipPermission: true,
    handler: (_args, invocation) => onToolCall(invocation),
  }));
  const system = spec.system.trim().length > 0 ? spec.system : DEFAULT_SYSTEM_PROMPT;
  return {
    model: spec.model,
    ...(spec.longContext ? { contextTier: "long_context" as const } : {}),
    ...(spec.effort === undefined ? {} : { reasoningEffort: spec.effort }),
    streaming: true,
    workingDirectory: config.cwd,
    systemMessage: { mode: "replace", content: `${system}\n\n${TOOL_RULES}` },
    tools,
    // Only the client's tools exist: none of Copilot's own shell, file or agent tools.
    availableTools: tools.map((t) => t.name),
    allowMultipleToolCalls: true,
    skipCustomInstructions: true,
    enableConfigDiscovery: false,
    infiniteSessions: { enabled: false },
    onPermissionRequest: () => ({
      kind: "reject",
      feedback: "conduit only exposes the client's tools.",
    }),
  };
}

/** The client's tool result in the shape Copilot's tool handlers return. */
export function toolResponse(result: ToolResult): ToolResultObject {
  const text = result.content
    .filter((c): c is Extract<ToolResultContent, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const images = result.content.flatMap((c) =>
    c.type === "image" ? [{ type: "image" as const, data: c.data, mimeType: c.mimeType }] : [],
  );
  return {
    textResultForLlm: text,
    ...(images.length > 0 ? { binaryResultsForLlm: images } : {}),
    resultType: result.isError ? "failure" : "success",
    ...(result.isError ? { error: text } : {}),
  };
}

function normalizeSchema(parameters: Record<string, unknown> | undefined): Record<string, unknown> {
  if (parameters && parameters.type === "object") return parameters;
  return { type: "object", properties: {}, ...parameters };
}
