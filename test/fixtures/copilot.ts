import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelInfo, SessionConfig, SessionEvent } from "@github/copilot-sdk";
import { Trace, type TraceRecord } from "../../src/capture/recorder.ts";
import { defaultConfig, type CopilotConfig } from "../../src/config.ts";
import type { ChatMessage, FunctionTool } from "../../src/openai/types.ts";
import type {
  CopilotLauncher,
  CopilotRuntime,
  CopilotSessionHandle,
} from "../../src/providers/copilot/runtime.ts";
import type { CopilotProvider } from "../../src/providers/copilot/provider.ts";
import type { TurnEvent } from "../../src/providers/types.ts";

export const tools: FunctionTool[] = [
  {
    type: "function",
    function: { name: "lookup", description: "look something up", parameters: { type: "object" } },
  },
];

const model = (id: string, name: string, efforts: string[]): ModelInfo => ({
  id,
  name,
  capabilities: {
    supports: { vision: true, reasoningEffort: efforts.length > 0 },
    limits: { max_context_window_tokens: 400_000, max_output_tokens: 64_000 },
  },
  supportedReasoningEfforts: efforts,
});

const MODELS: ModelInfo[] = [
  // Copilot's router lists no limits of its own.
  { id: "auto", name: "Auto", capabilities: { supports: {}, limits: {} } } as unknown as ModelInfo,
  model("gpt-fake", "GPT Fake", ["low", "high"]),
  { ...model("gpt-off", "GPT Off", []), policy: { state: "disabled", terms: "" } },
];

/**
 * A scripted stand-in for the Copilot runtime. What a session does is picked from the
 * prompt text, and the login's state (the contents of `<home>/auth`) from its config dir.
 */
export function fakeCopilot(login = "ok") {
  const dir = mkdtempSync(path.join(tmpdir(), "conduit-copilot-test-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, "auth"), login);
  const created: SessionConfig[] = [];
  const prompts: string[] = [];
  const disposed: string[] = [];
  let launches = 0;

  const loginOf = (config: CopilotConfig): string => {
    const file = path.join(config.env.COPILOT_HOME ?? home, "auth");
    return existsSync(file) ? readFileSync(file, "utf8") : "anonymous";
  };

  const launch: CopilotLauncher = (config) => {
    launches++;
    const state = loginOf(config);
    const runtime: CopilotRuntime = {
      listModels: () => Promise.resolve(MODELS),
      authStatus: () =>
        Promise.resolve(
          state === "anonymous"
            ? { isAuthenticated: false, statusMessage: "Not signed in. Run `copilot login`." }
            : { isAuthenticated: true, authType: "user", login: "octocat" },
        ),
      quota: () =>
        Promise.resolve({
          chat: {
            isUnlimitedEntitlement: true,
            entitlementRequests: 0,
            usedRequests: 0,
            remainingPercentage: 100,
          },
          premium_interactions: {
            isUnlimitedEntitlement: false,
            entitlementRequests: 300,
            usedRequests: 75,
            remainingPercentage: 75,
            resetDate: "2030-01-01T00:00:00.000Z",
          },
        }),
      ping: () => Promise.resolve(),
      deleteSession: () => Promise.resolve(),
      createSession: (sessionConfig) => {
        created.push(sessionConfig);
        return Promise.resolve(script(sessionConfig, state, prompts));
      },
    };
    return Promise.resolve({
      runtime,
      dispose: () => {
        disposed.push(state);
        return Promise.resolve();
      },
    });
  };

  const config: CopilotConfig = {
    ...defaultConfig().copilot,
    toolSettleMs: 40,
    env: { COPILOT_HOME: home },
  };
  return {
    dir,
    home,
    config,
    launch,
    created,
    prompts,
    disposed,
    launches: () => launches,
    file: (name: string) => path.join(dir, name),
  };
}

function script(config: SessionConfig, login: string, prompts: string[]): CopilotSessionHandle {
  const handlers = new Set<(event: SessionEvent) => void>();
  const emit = (type: string, data: Record<string, unknown>): void => {
    for (const h of handlers) h({ type, data } as unknown as SessionEvent);
  };
  const call = async (name: string, args: unknown, id: string): Promise<string> => {
    const tool = config.tools?.find((t) => t.name === name);
    const result = (await tool?.handler?.(args, {
      sessionId: "fake",
      toolCallId: id,
      toolName: name,
      arguments: args,
    })) as { textResultForLlm: string };
    return result.textResultForLlm;
  };
  const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0): void =>
    emit("assistant.usage", { inputTokens, outputTokens, cacheReadTokens });

  const run = async (prompt: string): Promise<void> => {
    if (login === "limited") {
      return emit("session.error", { errorType: "rate_limit", message: "Rate limit exceeded" });
    }
    if (prompt.includes("ping")) {
      emit("assistant.reasoning_delta", { deltaContent: "thinking" });
      emit("assistant.message_delta", { deltaContent: "po" });
      emit("assistant.message_delta", { deltaContent: "ng" });
      usage(100, 7, 40);
    } else if (prompt.includes("two-tools")) {
      usage(100, 2);
      const [a, b] = await Promise.all([
        call("lookup", {}, "call-a"),
        call("lookup", {}, "call-b"),
      ]);
      emit("assistant.message_delta", { deltaContent: `got: ${a} + ${b}` });
      usage(150, 4);
    } else if (prompt.includes("tool lookup")) {
      usage(100, 2);
      const text = await call("lookup", { q: "x" }, "call-1");
      emit("assistant.message_delta", { deltaContent: `got: ${text}` });
      usage(150, 4);
    } else if (prompt.includes("history")) {
      emit("assistant.message_delta", { deltaContent: `prompt: ${prompt}` });
    } else {
      emit("assistant.message_delta", { deltaContent: "unknown prompt" });
    }
    emit("session.idle", {});
  };

  return {
    sessionId: "fake-session",
    on: (handler: (event: SessionEvent) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    send: (options: string | { prompt: string }) => {
      const prompt = typeof options === "string" ? options : options.prompt;
      prompts.push(prompt);
      setImmediate(() => void run(prompt));
      return Promise.resolve("message-id");
    },
    abort: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
  };
}

export interface Outcome {
  text: string;
  reasoning: string;
  calls: Array<{ id: string; name: string; args: string }>;
  done: Extract<TurnEvent, { type: "done" }> | undefined;
  error: Extract<TurnEvent, { type: "error" }> | undefined;
}

export async function collect(events: AsyncIterable<TurnEvent>): Promise<Outcome> {
  const out: Outcome = { text: "", reasoning: "", calls: [], done: undefined, error: undefined };
  for await (const e of events) {
    if (e.type === "text") out.text += e.delta;
    else if (e.type === "reasoning") out.reasoning += e.delta;
    else if (e.type === "tool_call_start") {
      out.calls[e.index] = { id: e.id, name: e.name, args: "" };
    } else if (e.type === "tool_call_args") out.calls[e.index]!.args += e.delta;
    else if (e.type === "done") out.done = e;
    else out.error = e;
  }
  return out;
}

export function turn(
  provider: CopilotProvider,
  messages: ChatMessage[],
  options: { effort?: string; signal?: AbortSignal } = {},
) {
  return collect(
    provider.turn({
      request: { model: "gpt-fake", messages, tools },
      upstreamModel: "gpt-fake",
      effort: options.effort,
      signal: options.signal ?? new AbortController().signal,
      trace: new Trace(false, {} as TraceRecord, undefined),
    }),
  );
}

export const user = (content: string): ChatMessage => ({ role: "user", content });
