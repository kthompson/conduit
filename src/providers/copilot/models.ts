import type { CopilotConfig } from "../../config.ts";
import { queryCopilot, type CopilotLauncher, type CopilotRuntime } from "./runtime.ts";

export interface CopilotModelInfo {
  /** The id Copilot knows the model by. */
  id: string;
  name: string;
  contextWindow: number;
  /** What a request may carry on the default tier; often far less than the model's full window. */
  maxPromptTokens: number | undefined;
  /** What it may carry on the long context tier, for models that have one. */
  longContextPromptTokens: number | undefined;
  maxOutputTokens: number | undefined;
  supportedEfforts: string[];
  supportsImageInput: boolean | undefined;
}

/** The chat models this login can use. Copilot's "auto" router has no limits of its own and is left out. */
export async function listCopilotModels(runtime: CopilotRuntime): Promise<CopilotModelInfo[]> {
  const models = await runtime.listModels();
  return models
    .filter(
      (m) => m.policy?.state !== "disabled" && m.capabilities.limits.max_context_window_tokens,
    )
    .map((m) => {
      // The model-wide limit is the long tier's; the default tier's is only in the pricing.
      const prices = m.billing?.tokenPrices;
      const long = prices?.longContext?.maxPromptTokens;
      return {
        id: m.id,
        name: m.name,
        contextWindow: m.capabilities.limits.max_context_window_tokens,
        maxPromptTokens:
          (long === undefined ? undefined : prices?.maxPromptTokens) ??
          m.capabilities.limits.max_prompt_tokens,
        longContextPromptTokens: long,
        maxOutputTokens: m.capabilities.limits.max_output_tokens,
        supportedEfforts: m.supportedReasoningEfforts ?? [],
        supportsImageInput: m.capabilities.supports?.vision,
      };
    });
}

/** Asks a short-lived Copilot runtime which models this login can use. */
export function fetchCopilotModels(
  config: CopilotConfig,
  launch?: CopilotLauncher,
): Promise<CopilotModelInfo[]> {
  return queryCopilot(config, listCopilotModels, launch);
}
