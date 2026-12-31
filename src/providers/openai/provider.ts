import type { OpenAIConfig } from "../../config.ts";
import { log } from "../../log.ts";
import { canonicalId } from "../../routing/canonical.ts";
import type { ProviderRegistry } from "../registry.ts";
import type { OpenAIEntry } from "../store.ts";
import type { ModelEntry, Provider, ProviderSettings, TurnEvent, TurnInput } from "../types.ts";
import { chatCompletion, fetchModels, rejectsEffort, upstreamBody } from "./client.ts";

const MODEL_CACHE_MS = 5 * 60 * 1000;
/** After a failed listing, wait this long before asking that server again. */
const FAILURE_CACHE_MS = 60 * 1000;

interface Listing {
  /** The server and key the listing came from, so editing either asks again. */
  source: string;
  until: number;
  models: ModelEntry[];
}

const sourceOf = (entry: OpenAIEntry) => `${entry.baseUrl}\n${entry.apiKey ?? ""}`;

/**
 * The id a server's model merges under: OpenRouter's `anthropic/claude-sonnet-5.5` and Ollama's
 * `hf.co/org/model` drop everything up to the last slash, so they meet other providers' spellings.
 */
export function listedId(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1) || id;
}

const keyOf = (id: string) => canonicalId(listedId(id));

/** A server's own id for `model`: an exact match first, then any spelling that merges with it. */
function find(models: readonly ModelEntry[], model: string): ModelEntry | undefined {
  const key = keyOf(model);
  return models.find((m) => m.id === model) ?? models.find((m) => keyOf(m.id) === key);
}

/**
 * Any server that speaks the OpenAI Chat Completions API (Ollama, LM Studio, vLLM, llama.cpp,
 * OpenRouter, ...). Each server is a login added in the web UI. Unlike the agent providers there is
 * no process and no session to keep warm: every turn is one HTTP request, forwarded as is.
 *
 * Models merge by canonical id, across servers here and with the other providers in the router. A
 * model several servers list is tried on each in priority order, moving on when one answers with an
 * error before anything streamed.
 */
export class OpenAIProvider implements Provider {
  readonly name = "openai";
  readonly settings: ProviderSettings;
  private readonly config: OpenAIConfig;
  private readonly registry: ProviderRegistry;
  private readonly listings = new Map<string, Listing>();

  constructor(config: OpenAIConfig, registry: ProviderRegistry) {
    this.config = config;
    this.registry = registry;
    this.settings = {
      effort: config.effort,
      reasoning: config.reasoning,
      contextWindow: config.contextWindow,
    };
  }

  /** Claims only what a server listed (judged from the last listing). */
  owns(model: string): boolean {
    return this.servers().some((s) => find(this.cached(s)?.models ?? [], model) !== undefined);
  }

  /**
   * Every enabled server's models, one entry per merged id (see `listedId`); the highest-priority
   * server's listing wins. A turn maps the listed id back to each server's own.
   */
  async listModels(): Promise<ModelEntry[]> {
    const servers = this.servers();
    if (servers.length === 0) return [];
    const lists = await Promise.all(servers.map((s) => this.modelsOf(s)));
    const merged = new Map<string, ModelEntry>();
    for (const list of lists) {
      for (const m of list) {
        const key = keyOf(m.id);
        if (merged.has(key)) continue;
        const id = listedId(m.id);
        merged.set(key, id === m.id ? m : { ...m, id, displayName: m.displayName ?? m.id });
      }
    }
    return [...merged.values()];
  }

  async *turn(input: TurnInput): AsyncIterable<TurnEvent> {
    const servers = this.servers();
    if (servers.length === 0) {
      yield {
        type: "error",
        message:
          "No OpenAI-compatible server is configured. Add one in the web UI (Providers, Add provider).",
      };
      return;
    }
    const serving = this.serving(servers, input.upstreamModel);
    const skip = new Set(servers.filter((s) => !serving.has(s.id)).map((s) => s.id));
    const pinned =
      input.loginId === undefined
        ? undefined
        : servers.find((server) => server.id === input.loginId);
    if (input.loginId !== undefined && pinned === undefined) {
      yield {
        type: "error",
        message: `OpenAI-compatible server "${input.loginId}" is unavailable`,
      };
      return;
    }
    const errors: string[] = [];
    let last: Extract<TurnEvent, { type: "error" }> | undefined;
    for (;;) {
      const entry = pinned ?? (this.registry.pick(skip, "openai") as OpenAIEntry | undefined);
      if (!entry) {
        yield last && errors.length === 1
          ? last
          : {
              type: "error",
              message:
                errors.length > 0
                  ? errors.join("; ")
                  : "No OpenAI-compatible server serving this model is available: each is disabled, rate limited or failing authentication.",
              ...(last?.failure ? { failure: last.failure } : {}),
            };
        return;
      }
      skip.add(entry.id);
      const model = serving.get(entry.id) ?? input.upstreamModel;
      input.trace.note("forwarding to OpenAI-compatible server", {
        provider: entry.id,
        baseUrl: entry.baseUrl,
        model,
      });
      const { first, rest } = await this.attempt(entry, model, input);
      if (first?.type === "error") {
        await rest.return?.();
        if (input.signal.aborted) {
          yield first;
          return;
        }
        if (first.failure) {
          const { kind, resetsAt } = first.failure;
          this.registry.markFailed(entry.id, kind, first.message, resetsAt);
        }
        if (pinned !== undefined) {
          yield first;
          return;
        }
        log.info("OpenAI-compatible server failed; trying the next", {
          provider: entry.id,
          reason: first.message,
        });
        errors.push(`${entry.name}: ${first.message}`);
        last = first;
        continue;
      }
      if (first) yield* this.recorded(entry.id, first);
      for (let next = await rest.next(); !next.done; next = await rest.next()) {
        yield* this.recorded(entry.id, next.value);
      }
      return;
    }
  }

  unavailable(loginId?: string): boolean {
    if (loginId !== undefined) return !this.registry.isReady(loginId);
    return this.registry.noneReady("openai");
  }

  async close(): Promise<void> {}

  /** One server's first event and the rest of its stream; retries once without an effort the server refuses. */
  private async attempt(
    entry: OpenAIEntry,
    model: string,
    input: TurnInput,
  ): Promise<{ first: TurnEvent | undefined; rest: AsyncIterator<TurnEvent> }> {
    const start = (effort: string | undefined) =>
      chatCompletion({
        server: { baseUrl: entry.baseUrl, apiKey: entry.apiKey },
        body: upstreamBody(input.request, model, effort),
        signal: input.signal,
        timeoutMs: this.config.requestTimeoutSeconds * 1000,
      })[Symbol.asyncIterator]();
    const effort = this.usableEffort(entry, model, input.effort);
    let rest = start(effort);
    let next = await rest.next();
    if (
      effort !== undefined &&
      !next.done &&
      next.value.type === "error" &&
      rejectsEffort(next.value.message)
    ) {
      log.info("server refused reasoning_effort; retrying without it", {
        provider: entry.id,
        model,
      });
      await rest.return?.();
      rest = start(undefined);
      next = await rest.next();
    }
    return { first: next.done ? undefined : next.value, rest };
  }

  private *recorded(id: string, event: TurnEvent): Generator<TurnEvent> {
    if (event.type === "done") {
      const u = event.usage;
      this.registry.recordTurn(
        id,
        u
          ? {
              prompt: u.prompt_tokens,
              completion: u.completion_tokens,
              cached: u.prompt_tokens_details?.cached_tokens ?? 0,
            }
          : undefined,
      );
    }
    yield event;
  }

  /** Which servers list `model`, and the id each knows it by. Nobody listing it means everyone may try it as given. */
  private serving(servers: OpenAIEntry[], model: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const s of servers) {
      const found = find(this.cached(s)?.models ?? [], model);
      if (found) out.set(s.id, found.id);
    }
    if (out.size === 0) for (const s of servers) out.set(s.id, model);
    return out;
  }

  /** Drops an effort the server says the model does not support, rather than failing the request. */
  private usableEffort(
    entry: OpenAIEntry,
    model: string,
    effort: string | undefined,
  ): string | undefined {
    if (effort === undefined) return undefined;
    const efforts = this.cached(entry)?.models.find((m) => m.id === model)?.supportedEfforts;
    return efforts === undefined || efforts.includes(effort) ? effort : undefined;
  }

  private servers(): OpenAIEntry[] {
    return this.registry.store.enabled("openai") as OpenAIEntry[];
  }

  private cached(entry: OpenAIEntry): Listing | undefined {
    const listing = this.listings.get(entry.id);
    return listing?.source === sourceOf(entry) ? listing : undefined;
  }

  private async modelsOf(entry: OpenAIEntry): Promise<ModelEntry[]> {
    const cached = this.cached(entry);
    if (cached && Date.now() < cached.until) return cached.models;
    const source = sourceOf(entry);
    try {
      const models = await fetchModels({ baseUrl: entry.baseUrl, apiKey: entry.apiKey });
      this.listings.set(entry.id, { source, until: Date.now() + MODEL_CACHE_MS, models });
      return models;
    } catch (error) {
      log.warn("could not list models", { provider: entry.id, error: String(error) });
      const models = cached?.models ?? [];
      this.listings.set(entry.id, { source, until: Date.now() + FAILURE_CACHE_MS, models });
      return models;
    }
  }
}
