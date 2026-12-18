import type { SessionEvent, ToolResultObject } from "@github/copilot-sdk";
import type { Trace } from "../../capture/recorder.ts";
import type { CopilotConfig } from "../../config.ts";
import type { ToolResultContent, UserBlock } from "../conversation.ts";
import { aliasFor, PendingToolCalls } from "../pendingTools.ts";
import { BaseSession, type SessionSpec } from "../session.ts";
import type { TurnEvent, TurnFailure } from "../types.ts";
import {
  launchCopilot,
  type CopilotLauncher,
  type CopilotRuntime,
  type CopilotSessionHandle,
} from "./runtime.ts";
import { renderHistory } from "./seed.ts";
import { buildSessionConfig, classifyCopilotFailure, toolResponse } from "./translate.ts";

/** How often a live runtime is checked while a session holds it. */
const LIVENESS_MS = 10_000;

export interface CopilotSessionOptions extends SessionSpec {
  config: CopilotConfig;
  launch?: CopilotLauncher | undefined;
}
interface LateCall {
  callId: string;
  name: string;
  args: string;
}

/**
 * One live Copilot runtime holding one session. The turn lifecycle lives in
 * `BaseSession`; this class drives the runtime through the Copilot SDK and
 * exposes the client's tools to it as custom tools.
 *
 * Copilot calls a custom tool by awaiting its handler, so a call stays open
 * until the HTTP client returns its result. Calls that arrive close together
 * are handed to the client as one batch.
 */
export class CopilotSession extends BaseSession {
  protected readonly label = "Copilot";

  private readonly config: CopilotConfig;
  private readonly launch: CopilotLauncher;
  private readonly effort: string | undefined;
  private readonly pending = new PendingToolCalls();
  private readonly toClient = new Map<string, string>();
  private readonly toCopilot = new Map<string, string>();
  private readonly ready: Promise<CopilotSessionHandle>;
  private readonly transcript_: string;
  private runtime: CopilotRuntime | undefined;
  private dispose: (() => Promise<void>) | undefined;
  private handle: CopilotSessionHandle | undefined;
  private liveness: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private seeded = false;
  /** Calls that arrived while no HTTP turn was open; the next turn announces them. */
  private lateCalls: LateCall[] = [];
  private settleTimer: NodeJS.Timeout | undefined;
  private lastError: { type: string | undefined; message: string } | undefined;

  constructor(options: CopilotSessionOptions, onClose: (session: CopilotSession) => void) {
    super(options, onClose);
    this.config = options.config;
    this.launch = options.launch ?? launchCopilot;
    this.effort = options.effort;
    this.transcript_ = renderHistory(options.history ?? []);
    for (const tool of options.tools) {
      const alias = aliasFor(tool.function.name);
      this.toClient.set(alias, tool.function.name);
      this.toCopilot.set(tool.function.name, alias);
    }
    this.ready = this.boot(options);
    // A failed boot is reported through the first turn; this only keeps it from being unhandled.
    this.ready.catch(() => {});
  }

  sendUser(
    blocks: UserBlock[],
    incoming: string[],
    trace: Trace,
    signal: AbortSignal,
  ): AsyncIterable<TurnEvent> {
    const events = this.begin(incoming, trace, signal);
    void this.startCopilotTurn(blocks);
    return events;
  }

  protected deliverResult(callId: string, content: ToolResultContent[]): void {
    this.pending.deliver(callId, content);
  }

  protected failureFor(reason: string): TurnFailure | undefined {
    return classifyCopilotFailure(this.lastError?.type, this.lastError?.message ?? reason);
  }

  protected teardown(reason: string): void {
    clearTimeout(this.settleTimer);
    clearInterval(this.liveness);
    this.pending.cancelAll(`Session closed: ${reason}`);
    this.unsubscribe?.();
    const { handle, runtime, dispose } = this;
    void (async () => {
      try {
        await handle?.abort();
        await handle?.disconnect();
        await runtime?.deleteSession(handle?.sessionId ?? "");
      } catch {}
      await dispose?.();
    })();
  }

  protected override onTurnBegin(): void {
    const late = this.lateCalls;
    this.lateCalls = [];
    for (const call of late) this.announce(call.callId, call.name, call.args);
  }

  private async boot(options: CopilotSessionOptions): Promise<CopilotSessionHandle> {
    const { runtime, dispose } = await this.launch(this.config);
    if (this.isClosed()) {
      await dispose();
      throw new Error("session closed while starting");
    }
    this.runtime = runtime;
    this.dispose = dispose;
    const handle = await runtime.createSession(
      buildSessionConfig(options, this.config, this.toCopilot, (call) => this.handleToolCall(call)),
    );
    if (this.isClosed()) {
      void handle.disconnect().catch(() => {});
      await dispose();
      throw new Error("session closed while starting");
    }
    this.handle = handle;
    this.unsubscribe = handle.on((event) => this.handleEvent(event));
    // The SDK has no exit callback, so a dead runtime is noticed by asking it something.
    this.liveness = setInterval(() => {
      runtime.ping().catch((error: unknown) => {
        this.close(
          `copilot runtime stopped: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, LIVENESS_MS);
    this.liveness.unref();
    return handle;
  }

  /** The session can be closed while a boot step is awaited; a method keeps that visible to the compiler. */
  private isClosed(): boolean {
    return this.state === "closed";
  }

  private async startCopilotTurn(blocks: UserBlock[]): Promise<void> {
    try {
      const handle = await this.ready;
      let prompt = blocks
        .filter((b): b is Extract<UserBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n\n");
      if (!this.seeded) {
        this.seeded = true;
        if (this.transcript_.length > 0) prompt = `${this.transcript_}\n\n[user]\n${prompt}`;
      }
      const attachments = blocks.flatMap((b) =>
        b.type === "image" && b.source.type === "base64"
          ? [{ type: "blob" as const, data: b.source.data, mimeType: b.source.media_type }]
          : [],
      );
      await handle.send({ prompt, ...(attachments.length > 0 ? { attachments } : {}) });
    } catch (error) {
      if (this.turn === undefined) return;
      const message = error instanceof Error ? error.message : String(error);
      this.fail(message, classifyCopilotFailure(this.lastError?.type, message));
    }
  }

  private handleEvent(event: SessionEvent): void {
    this.turn?.trace.upstream(event);
    switch (event.type) {
      case "assistant.message_delta":
        return this.emit({ type: "text", delta: event.data.deltaContent });
      case "assistant.reasoning_delta":
        return this.emit({ type: "reasoning", delta: event.data.deltaContent });
      case "assistant.usage":
        return this.handleUsage(event.data);
      case "session.error":
        this.lastError = { type: event.data.errorType, message: event.data.message };
        return this.fail(
          event.data.message,
          classifyCopilotFailure(event.data.errorType, event.data.message),
        );
      case "session.idle":
        // Copilot is idle once it has answered; a turn waiting on tool results never reaches here.
        if (this.turn) this.finish("stop");
        return;
      default:
        return;
    }
  }

  private handleUsage(data: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }): void {
    const turn = this.turn;
    if (!turn) return;
    const cacheRead = data.cacheReadTokens ?? 0;
    const cacheWrite = data.cacheWriteTokens ?? 0;
    // Copilot reports input in OpenAI's sense: cached tokens are part of it.
    turn.usage.input += Math.max(0, (data.inputTokens ?? 0) - cacheRead - cacheWrite);
    turn.usage.cacheRead += cacheRead;
    turn.usage.cacheWrite += cacheWrite;
    turn.usage.output += data.outputTokens ?? 0;
  }

  private async handleToolCall(invocation: {
    toolCallId: string;
    toolName: string;
    arguments: unknown;
  }): Promise<ToolResultObject> {
    const name = this.toClient.get(invocation.toolName);
    if (name === undefined) {
      return toolResponse({
        content: [{ type: "text", text: `Unknown tool "${invocation.toolName}".` }],
        isError: true,
      });
    }
    const args = JSON.stringify(invocation.arguments ?? {});
    if (this.turn) this.announce(invocation.toolCallId, name, args);
    else this.lateCalls.push({ callId: invocation.toolCallId, name, args });
    return toolResponse(await this.pending.wait(invocation.toolCallId));
  }

  /** Tells the client about a tool call, then waits briefly for siblings before ending the turn. */
  private announce(callId: string, name: string, args: string): void {
    const turn = this.turn;
    if (!turn) return;
    const index = this.startToolCall(callId, name);
    this.emit({ type: "tool_call_args", index, delta: args });
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      if (this.turn === turn) this.finish("tool_calls");
    }, this.config.toolSettleMs);
  }
}
