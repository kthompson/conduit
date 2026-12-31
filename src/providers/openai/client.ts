import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  ChatCompletionRequest,
  ChatMessage,
  FinishReason,
  Usage,
} from "../../openai/types.ts";
import { lookupModelsDev } from "../../routing/modelsDev.ts";
import { classifyFailure } from "../failure.ts";
import type { ModelEntry, TurnEvent } from "../types.ts";

/** Where one OpenAI-compatible server lives and how to authenticate to it. */
export interface Server {
  baseUrl: string;
  apiKey: string | undefined;
}

const AUTH_CODES: ReadonlySet<string> = new Set(["auth"]);

function headers(server: Server, extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: "application/json",
    ...(server.apiKey === undefined ? {} : { authorization: `Bearer ${server.apiKey}` }),
    ...extra,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const positiveNumber = lenient(z.number().positive());

const modelSchema = z.object({
  id: z.string().min(1),
  owned_by: lenient(z.string().min(1)),
  display_name: lenient(z.string()),
  name: lenient(z.string()),
  context_window: positiveNumber,
  context_length: positiveNumber,
  max_model_len: positiveNumber,
  max_output_tokens: positiveNumber,
  top_provider: lenient(
    z.object({ context_length: positiveNumber, max_completion_tokens: positiveNumber }),
  ),
  meta: lenient(z.object({ n_ctx_train: positiveNumber })),
  supported_reasoning_efforts: lenient(z.array(z.string())),
});

/**
 * One `/models` entry, reading the limits the common servers report: OpenAI's own fields, vLLM's
 * `max_model_len`, OpenRouter's `context_length` and `top_provider`, llama.cpp's `meta.n_ctx_train`.
 */
export function parseModel(raw: unknown): ModelEntry | undefined {
  const parsed = modelSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const m = parsed.data;
  const entry: ModelEntry = { id: m.id, ownedBy: m.owned_by ?? "openai" };
  const name = m.display_name ?? m.name;
  if (name && name !== m.id) entry.displayName = name;
  // A server that does not state its own limits (many minimal OpenAI-compatible APIs don't) falls
  // back to what models.dev knows about a model of this id.
  const fallback = lookupModelsDev(m.id);
  const contextWindow =
    m.context_window ??
    m.context_length ??
    m.max_model_len ??
    m.top_provider?.context_length ??
    m.meta?.n_ctx_train ??
    fallback?.contextWindow;
  if (contextWindow !== undefined) entry.contextWindow = contextWindow;
  const maxOutput =
    m.max_output_tokens ?? m.top_provider?.max_completion_tokens ?? fallback?.maxOutputTokens;
  if (maxOutput !== undefined) entry.maxOutputTokens = maxOutput;
  const efforts = m.supported_reasoning_efforts ?? fallback?.reasoningEfforts;
  if (efforts) entry.supportedEfforts = efforts;
  if (fallback?.supportsImageInput !== undefined) {
    entry.supportsImageInput = fallback.supportsImageInput;
  }
  return entry;
}

/** The server's model list. Throws when it cannot be reached or answers with an error. */
export async function fetchModels(server: Server, signal?: AbortSignal): Promise<ModelEntry[]> {
  const res = await fetch(`${server.baseUrl}/models`, {
    headers: headers(server),
    signal: signal ?? AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(await errorText(res));
  const body = record(await res.json());
  const list: unknown[] = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models)
      ? body.models
      : [];
  return list.flatMap((m) => parseModel(m) ?? []);
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  let message = text.trim();
  try {
    const body = record(JSON.parse(text));
    const error = body?.error;
    const inner = typeof error === "string" ? error : record(error)?.message;
    if (typeof inner === "string" && inner.length > 0) message = inner;
    else if (typeof body?.message === "string") message = body.message;
  } catch {
    // Not JSON: the text itself is the message.
  }
  return `${res.status} ${res.statusText}${message ? `: ${message.slice(0, 500)}` : ""}`.trim();
}

/** Unix milliseconds from a `retry-after` header, which is seconds or an HTTP date. */
function retryAfter(res: Response): number | undefined {
  const value = res.headers.get("retry-after");
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Date.now() + seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
}

/** Keeps the fields every server accepts; drops thinking and client-specific extras. */
function cleanMessage(m: ChatMessage): Record<string, unknown> {
  const raw = m as Record<string, unknown>;
  const out: Record<string, unknown> = { role: m.role };
  for (const key of ["content", "name", "tool_calls", "tool_call_id"]) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  if (m.role === "assistant" && out.content === undefined) out.content = null;
  return out;
}

/** The request as forwarded: always streamed, with usage, under the server's own model id. */
export function upstreamBody(
  request: ChatCompletionRequest,
  model: string,
  effort: string | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if (key.startsWith("_") || key === "reasoning_effort" || key === "stream_options") continue;
    body[key] = value;
  }
  body.model = model;
  body.messages = request.messages.map(cleanMessage);
  body.stream = true;
  body.stream_options = { include_usage: true };
  if (effort !== undefined) body.reasoning_effort = effort;
  return body;
}

function finishReason(value: unknown, sawTools: boolean): FinishReason {
  if (value === "length" || value === "content_filter") return value;
  if (value === "tool_calls" || value === "function_call" || sawTools) return "tool_calls";
  return "stop";
}

function parseUsage(raw: unknown): Usage | undefined {
  const u = record(raw);
  if (typeof u?.prompt_tokens !== "number" || typeof u.completion_tokens !== "number") {
    return undefined;
  }
  const usage: Usage = {
    prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens,
    total_tokens:
      typeof u.total_tokens === "number" ? u.total_tokens : u.prompt_tokens + u.completion_tokens,
  };
  const cached = record(u.prompt_tokens_details)?.cached_tokens;
  if (typeof cached === "number") usage.prompt_tokens_details = { cached_tokens: cached };
  return usage;
}

/** Turns streamed chunks (or a whole non-streamed answer) into conduit's turn events. */
class Translator {
  private readonly indexes = new Map<number, number>();
  private finish: unknown;
  usage: Usage | undefined;

  *chunk(raw: unknown): Generator<TurnEvent> {
    const c = record(raw);
    if (!c) return;
    const error = c.error;
    if (error !== undefined) {
      const message = typeof error === "string" ? error : record(error)?.message;
      throw new Error(typeof message === "string" ? message : JSON.stringify(error));
    }
    this.usage = parseUsage(c.usage) ?? this.usage;
    const choice = record(Array.isArray(c.choices) ? c.choices[0] : undefined);
    if (!choice) return;
    // A non-streamed answer carries `message` where a chunk carries `delta`.
    const delta = record(choice.delta) ?? record(choice.message);
    if (delta) yield* this.delta(delta);
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      this.finish = choice.finish_reason;
    }
  }

  done(): TurnEvent {
    return {
      type: "done",
      finishReason: finishReason(this.finish, this.indexes.size > 0),
      usage: this.usage,
    };
  }

  private *delta(delta: Record<string, unknown>): Generator<TurnEvent> {
    // vLLM and DeepSeek say `reasoning_content`; Ollama and OpenRouter say `reasoning`.
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning.length > 0) {
      yield { type: "reasoning", delta: reasoning };
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      yield { type: "text", delta: delta.content };
    }
    const calls: unknown[] = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const [position, raw] of calls.entries()) {
      const call = record(raw);
      if (!call) continue;
      const fn = record(call.function);
      const upstream = typeof call.index === "number" ? call.index : position;
      let index = this.indexes.get(upstream);
      if (index === undefined) {
        index = this.indexes.size;
        this.indexes.set(upstream, index);
        const id =
          typeof call.id === "string" && call.id.length > 0
            ? call.id
            : `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
        const name = typeof fn?.name === "string" ? fn.name : "";
        yield { type: "tool_call_start", index, id, name };
      }
      const args = fn?.arguments;
      if (typeof args === "string" && args.length > 0) {
        yield { type: "tool_call_args", index, delta: args };
      } else if (record(args)) {
        yield { type: "tool_call_args", index, delta: JSON.stringify(args) };
      }
    }
  }
}

const field = (line: string) => line.slice(5).replace(/^ /, "");

async function* sseData(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        if (data.length > 0) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) {
        data.push(field(line));
      }
    }
  }
  if (buffer.startsWith("data:")) data.push(field(buffer));
  if (data.length > 0) yield data.join("\n");
}

export interface ChatOptions {
  server: Server;
  body: Record<string, unknown>;
  signal: AbortSignal;
  /** Milliseconds to wait for the server to start answering. */
  timeoutMs: number;
}

function failureCode(status: number): string | undefined {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  return undefined;
}

/** Sends a chat completion request and yields its events. Always ends with `done` or `error`. */
export async function* chatCompletion(options: ChatOptions): AsyncIterable<TurnEvent> {
  const { server, body, signal } = options;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: headers(server, {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
      }),
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, timeout.signal]),
    });
    clearTimeout(timer);
  } catch (error) {
    // Cleared before yielding: a caller that stops at this error never resumes the generator.
    clearTimeout(timer);
    const reason = timeout.signal.aborted
      ? `no answer within ${Math.round(options.timeoutMs / 1000)}s`
      : error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : String(error);
    yield { type: "error", message: `Could not reach ${server.baseUrl}: ${reason}` };
    return;
  }

  if (!res.ok) {
    const message = await errorText(res);
    const code = failureCode(res.status);
    const failure = code
      ? classifyFailure(code, message, { resetsAt: retryAfter(res), authCodes: AUTH_CODES })
      : undefined;
    yield { type: "error", message, ...(failure ? { failure } : {}) };
    return;
  }

  const translator = new Translator();
  try {
    if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      // A server that ignored `stream: true` answers with the whole completion at once.
      yield* translator.chunk(await res.json());
    } else if (res.body) {
      for await (const data of sseData(res.body)) {
        if (data.trim() === "[DONE]") break;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        yield* translator.chunk(parsed);
      }
    }
  } catch (error) {
    const message = signal.aborted
      ? "client disconnected"
      : error instanceof Error
        ? error.message
        : String(error);
    yield { type: "error", message };
    return;
  }
  yield translator.done();
}

/** Whether a 400 is the server refusing `reasoning_effort`, as Ollama does for a model that does not think. */
export function rejectsEffort(message: string): boolean {
  return /^400\b/.test(message) && /reason|think|effort/i.test(message);
}
