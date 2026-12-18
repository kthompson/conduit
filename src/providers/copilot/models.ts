import type { CopilotConfig } from "../../config.ts";
import { queryCopilot, type CopilotLauncher, type CopilotRuntime } from "./runtime.ts";

export interface CopilotModelInfo {
  /** The id Copilot knows the model by. */
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number | undefined;
  supportedEfforts: string[];
}

/** The chat models this login can use. Copilot's "auto" router has no limits of its own and is left out. */
export async function listCopilotModels(runtime: CopilotRuntime): Promise<CopilotModelInfo[]> {
  const models = await runtime.listModels();
  return models
    .filter(
      (m) => m.policy?.state !== "disabled" && m.capabilities.limits.max_context_window_tokens,
    )
    .map((m) => ({
      id: m.id,
      name: m.name,
      contextWindow: m.capabilities.limits.max_context_window_tokens,
      maxOutputTokens: m.capabilities.limits.max_output_tokens,
      supportedEfforts: m.supportedReasoningEfforts ?? [],
    }));
}

/** Asks a short-lived Copilot runtime which models this login can use. */
export function fetchCopilotModels(
  config: CopilotConfig,
  launch?: CopilotLauncher,
): Promise<CopilotModelInfo[]> {
  return queryCopilot(config, listCopilotModels, launch);
}
