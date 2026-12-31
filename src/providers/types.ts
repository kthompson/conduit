import type { ReasoningOutput } from "../config.ts";
import type { ChatCompletionRequest, FinishReason, Usage } from "../openai/types.ts";
import type { Trace } from "../capture/recorder.ts";

/** Normalized output of one provider turn, independent of the client wire format. */
export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_args"; index: number; delta: string }
  | { type: "done"; finishReason: FinishReason; usage: Usage | undefined }
  | { type: "error"; message: string; failure?: TurnFailure };

/** Why a turn failed, when the cause means this provider (not the request) is the problem. */
export interface TurnFailure {
  kind: "rate_limit" | "auth";
  /** Unix milliseconds when a rate limit lifts, if the provider said. */
  resetsAt?: number;
}

export interface TurnInput {
  request: ChatCompletionRequest;
  /** Model id after config routing; what the provider should run. */
  upstreamModel: string;
  effort: string | undefined;
  /** Run on the provider's long context tier, for providers that have one. */
  longContext?: boolean;
  /**
   * Pins this turn to one specific login (as opposed to any login of the
   * provider's type). Set when the router is failing over across a global,
   * cross-type order of individual logins rather than whole provider types: the
   * provider must use exactly this one and report an error rather than silently
   * trying a sibling login of its own.
   */
  loginId?: string;
  /** Aborted when the client disconnects. */
  signal: AbortSignal;
  trace: Trace;
}

export interface ModelEntry {
  id: string;
  ownedBy: string;
  displayName?: string;
  supportedEfforts?: string[];
  contextWindow?: number;
  /** The window on the provider's long context tier, when it has one. */
  longContextWindow?: number;
  /** A limit on the prompt alone, when the provider states one rather than a total window. */
  maxPromptTokens?: number;
  maxOutputTokens?: number;
  /** Whether the model accepts image input, when known. */
  supportsImageInput?: boolean;
}

/** How a provider's output and defaults are presented to clients. */
export interface ProviderSettings {
  /** Effort used when the request does not carry one. */
  effort: string | undefined;
  /** How thinking is surfaced in chat completion output. */
  reasoning: ReasoningOutput;
  /** Context window advertised for models that have not reported their own. */
  contextWindow: number | undefined;
}

export interface Provider {
  readonly name: string;
  readonly settings: ProviderSettings;
  /** Whether this provider serves `model`, judged from its id alone. */
  owns(model: string): boolean;
  listModels(): Promise<ModelEntry[]>;
  /**
   * Whether `input` continues a conversation this provider is holding live (a follow-up, or
   * tool results it is waiting for). Lets the router send it back to the provider it started on.
   */
  continues?(input: TurnInput): boolean;
  /**
   * Whether this provider should be tried last. With no login given: every login
   * this provider has is limited or logged out. With a login given (the router
   * failing over across a global, cross-type order): that one specific login.
   */
  unavailable?(loginId?: string): boolean;
  /** Runs one tiny turn so the provider learns `model`'s real limits, which then show up in listModels(). */
  probe?(model: string): Promise<boolean>;
  /** Runs one turn. The stream always ends with a `done` or `error` event. */
  turn(input: TurnInput): AsyncIterable<TurnEvent>;
  close(): Promise<void>;
}
