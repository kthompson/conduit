import type { ProviderName } from "../config.ts";
import { log } from "../log.ts";
import { HttpError } from "../openai/types.ts";
import type { ModelEntry, Provider, TurnEvent, TurnInput } from "../providers/types.ts";
import { defaultChain } from "./canonical.ts";
import { defaultRoutesPath, RouteStore } from "./store.ts";

const CATALOG_TTL_MS = 30_000;
/** A provider that cannot list its models in this long is left out of the catalog for now. */
const LIST_TIMEOUT_MS = 10_000;

type Providers = Partial<Record<ProviderName, Provider>>;

/** One provider that can serve a request, and the id it knows the model by. */
export interface Candidate {
  name: ProviderName;
  provider: Provider;
  upstream: string;
}

/** A model as the providers list it, merged across the providers that serve it. */
export interface CatalogEntry {
  /** The canonical id every spelling of the model resolves to. */
  key: string;
  /** The id shown to clients: the one the model's first provider by default calls it. */
  id: string;
  displayName: string | undefined;
  /** Every provider that serves the model, with its own listing. */
  served: Array<{ name: ProviderName; provider: Provider; entry: ModelEntry }>;
  /** The providers tried, in order: the custom chain if there is one, else the default. */
  chain: ProviderName[];
  custom: boolean;
}

interface Listing {
  name: ProviderName;
  provider: Provider;
  models: ModelEntry[];
}

/**
 * Decides which providers serve a request. A model served by several providers
 * (Claude through Claude Code and through Copilot, GPT through Codex and
 * through Copilot) has a chain of them: the request goes to the first, and
 * moves down the chain when that one answers with an error before anything
 * reached the client. A conversation already live on one provider stays there.
 */
export class ModelRouter {
  readonly routes: RouteStore;
  private readonly providers: Providers;
  private readonly defaultProvider: ProviderName;
  private listings: { at: number; value: Listing[] } | undefined;
  private inflight: Promise<Listing[]> | undefined;

  constructor(providers: Providers, routes: RouteStore, defaultProvider: ProviderName) {
    this.providers = providers;
    this.routes = routes;
    this.defaultProvider = defaultProvider;
  }

  /** Every listed model, one entry per model however many providers serve it. */
  async catalog(): Promise<CatalogEntry[]> {
    const served = new Map<string, CatalogEntry["served"]>();
    for (const listing of await this.listAll()) {
      for (const entry of listing.models) {
        const key = this.routes.resolve(entry.id);
        const list = served.get(key) ?? [];
        // A provider that lists two spellings of one model is counted once.
        if (!list.some((s) => s.name === listing.name)) {
          list.push({ name: listing.name, provider: listing.provider, entry });
        }
        served.set(key, list);
      }
    }
    return [...served].map(([key, list]) => this.entryFor(key, list));
  }

  /** The `/v1/models` view: one entry per model, with the limits of the provider that will serve it. */
  async listModels(): Promise<ModelEntry[]> {
    return (await this.catalog()).map((model) => {
      const lead = model.served.find((s) => s.name === model.chain[0]) ?? model.served[0];
      if (!lead) return { id: model.id, ownedBy: "conduit" };
      const out: ModelEntry = Object.assign({}, lead.entry, { id: model.id });
      const contextWindow = lead.entry.contextWindow ?? lead.provider.settings.contextWindow;
      if (contextWindow !== undefined) out.contextWindow = contextWindow;
      return out;
    });
  }

  /** The providers to try for `model`, best first. Never empty. */
  async candidates(model: string): Promise<Candidate[]> {
    const key = this.routes.resolve(model);
    const entry = (await this.catalog()).find((e) => e.key === key);
    if (entry) {
      return entry.chain.flatMap((name) => {
        const s = entry.served.find((x) => x.name === name);
        return s ? [{ name, provider: s.provider, upstream: s.entry.id }] : [];
      });
    }
    // Not listed anywhere (an alias such as `opus`, or a provider that could not list): ask who claims it.
    for (const [name, provider] of Object.entries(this.providers) as Array<
      [ProviderName, Provider]
    >) {
      if (provider.owns(model)) return [{ name, provider, upstream: model }];
    }
    const provider = this.providers[this.defaultProvider];
    if (!provider) {
      throw new HttpError(
        400,
        `provider "${this.defaultProvider}" is not enabled on this server`,
        "model_not_found",
      );
    }
    return [{ name: this.defaultProvider, provider, upstream: model }];
  }

  /**
   * Runs a turn on the first candidate that does not answer with an error. The
   * provider already holding the conversation goes first; once something has
   * streamed to the client there is no going back, so only the first event decides.
   */
  async *turn(
    candidates: Candidate[],
    input: Omit<TurnInput, "upstreamModel">,
  ): AsyncIterable<TurnEvent> {
    const ordered = [
      ...candidates.filter((c) => c.provider.continues?.({ ...input, upstreamModel: c.upstream })),
      ...candidates.filter((c) => !c.provider.continues?.({ ...input, upstreamModel: c.upstream })),
    ];
    const failures: string[] = [];
    for (const [i, candidate] of ordered.entries()) {
      const stream = candidate.provider.turn({ ...input, upstreamModel: candidate.upstream });
      const events = stream[Symbol.asyncIterator]();
      let current = await events.next();
      const first = current.done ? undefined : current.value;
      if (first?.type === "error") {
        if (i < ordered.length - 1 && !input.signal.aborted) {
          log.info("model failed over to the next provider", {
            from: candidate.name,
            to: ordered[i + 1]?.name,
            reason: first.message,
          });
          failures.push(`${candidate.name}: ${first.message}`);
          continue;
        }
        if (failures.length > 0) {
          const message = [...failures, `${candidate.name}: ${first.message}`].join("; ");
          yield { type: "error", message, ...(first.failure ? { failure: first.failure } : {}) };
          return;
        }
      }
      while (!current.done) {
        yield current.value;
        current = await events.next();
      }
      return;
    }
  }

  /** Every provider behind this router. */
  providerList(): Array<[ProviderName, Provider]> {
    return Object.entries(this.providers) as Array<[ProviderName, Provider]>;
  }

  /** Drops what was learned about providers' models, so the next request asks again. */
  refresh(): void {
    this.listings = undefined;
  }

  private entryFor(key: string, list: CatalogEntry["served"]): CatalogEntry {
    const names = list.map((s) => s.name);
    const defaults = defaultChain(key, names);
    const custom = this.routes.chain(key)?.filter((n) => names.includes(n));
    const lead = list.find((s) => s.name === defaults[0]) ?? list[0];
    return {
      key,
      id: lead?.entry.id ?? key,
      displayName: lead?.entry.displayName,
      served: defaults.flatMap((name) => list.filter((s) => s.name === name)),
      chain: custom && custom.length > 0 ? custom : defaults,
      custom: custom !== undefined && custom.length > 0,
    };
  }

  private listAll(): Promise<Listing[]> {
    const cached = this.listings;
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return Promise.resolve(cached.value);
    this.inflight ??= this.load().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async load(): Promise<Listing[]> {
    const entries = Object.entries(this.providers) as Array<[ProviderName, Provider]>;
    const value = await Promise.all(
      entries.map(async ([name, provider]): Promise<Listing> => {
        try {
          const models = await Promise.race([
            provider.listModels(),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error("timed out listing models")),
                LIST_TIMEOUT_MS,
              ).unref(),
            ),
          ]);
          return { name, provider, models };
        } catch (error) {
          // One provider being unavailable must not hide the others' models.
          log.warn("could not list models", { provider: name, error: String(error) });
          return { name, provider, models: [] };
        }
      }),
    );
    this.listings = { at: Date.now(), value };
    return value;
  }
}

/** The router a running server uses: chains and aliases persisted in `models.json`, shared with the web UI. */
export function persistedRouter(providers: Providers, defaultProvider: ProviderName): ModelRouter {
  return new ModelRouter(providers, new RouteStore(defaultRoutesPath), defaultProvider);
}
