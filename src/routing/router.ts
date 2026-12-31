import type { ProviderName } from "../config.ts";
import { log } from "../log.ts";
import { HttpError } from "../openai/types.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ModelEntry, Provider, TurnEvent, TurnInput } from "../providers/types.ts";
import { conversationId } from "../providers/conversation.ts";
import { ActivityTracker, type ActivityHandle } from "./activity.ts";
import { defaultChain } from "./canonical.ts";
import { primeModelsDevCatalog } from "./modelsDev.ts";
import { defaultRoutesPath, RouteStore } from "./store.ts";

const CATALOG_TTL_MS = 30_000;
/** A provider that cannot list its models in this long is left out of the catalog for now. */
const LIST_TIMEOUT_MS = 10_000;
/** Windows this close to each other count as one tier. */
const TIER_TOLERANCE = 0.9;
/** The suffix Claude Code itself takes to mean the 1M window. */
const LARGE_SUFFIX = "[1m]";

type Providers = Partial<Record<ProviderName, Provider>>;

/** One provider that can serve a request, and the id it knows the model by. */
export interface Candidate {
  name: ProviderName;
  provider: Provider;
  upstream: string;
  longContext?: boolean;
  /** Pins this candidate to one specific login, for a registry-backed router's global order. */
  loginId?: string;
}

/** A model as the providers list it, merged across the providers that serve it. */
export interface CatalogEntry {
  /** The canonical id every spelling of the model resolves to. */
  key: string;
  /** The id shown to clients: the one the model's first provider by default calls it. */
  id: string;
  displayName: string | undefined;
  /** Every provider that serves the model, with its own listing. */
  served: Array<{
    name: ProviderName;
    provider: Provider;
    entry: ModelEntry;
    longContext?: boolean;
  }>;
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
 * With a `ProviderRegistry`, that chain is expanded to individual logins in the
 * registry's one global priority order (Providers page), so logins of different
 * types that both serve the model can interleave instead of trying one type's
 * logins fully before moving to the next type's.
 */
export class ModelRouter {
  readonly routes: RouteStore;
  /** Requests in flight, for the web UI's live view. */
  readonly activity = new ActivityTracker();
  private readonly providers: Providers;
  private readonly defaultProvider: ProviderName;
  /** When wired in, candidates are ordered by its global, cross-type login priority. */
  private readonly registry: ProviderRegistry | undefined;
  private listings: { at: number; value: Listing[] } | undefined;
  private inflight: Promise<Listing[]> | undefined;

  constructor(
    providers: Providers,
    routes: RouteStore,
    defaultProvider: ProviderName,
    registry?: ProviderRegistry,
  ) {
    this.providers = providers;
    this.routes = routes;
    this.defaultProvider = defaultProvider;
    this.registry = registry;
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
          list.push({ name: listing.name, provider: listing.provider, entry: shortName(entry) });
        }
        served.set(key, list);
      }
    }
    return [...served].flatMap(([key, list]) => this.tiersOf(this.entryFor(key, list)));
  }

  /**
   * Splits a model into one entry per context tier, so a client chooses how large a window it
   * wants and only providers that can hold it are in that entry's chain. The smallest tier keeps
   * the model's own id; larger ones are suffixed with their size.
   */
  private tiersOf(model: CatalogEntry): CatalogEntry[] {
    const options = model.served.flatMap((s) => {
      const window = s.entry.contextWindow ?? s.provider.settings.contextWindow;
      const long = s.entry.longContextWindow;
      return [
        { ...s, window, longContext: false },
        ...(long === undefined ? [] : [{ ...s, window: long, longContext: true }]),
      ];
    });
    const windows = options
      .filter((o) => model.chain.includes(o.name))
      .flatMap((o) => (o.window === undefined ? [] : [o.window]))
      .toSorted((a, b) => a - b);
    const tiers: Array<{ floor: number; top: number }> = [];
    for (const window of windows) {
      const last = tiers.at(-1);
      if (last && window * TIER_TOLERANCE <= last.floor) last.top = window;
      else tiers.push({ floor: window, top: window });
    }
    if (tiers.length === 0) return [model];

    return tiers.map((tier, i) => {
      const size = sizeLabel(tier.top);
      const suffix = i === 0 ? "" : `[${size.toLowerCase()}]`;
      const key = `${model.key}${suffix}`;
      const displayName =
        tiers.length === 1 ? model.displayName : `${model.displayName ?? model.id} (${size})`;
      const served = model.served.flatMap((s) => {
        const pick = options.find(
          (o) => o.name === s.name && (o.window === undefined || o.window >= tier.floor),
        );
        if (!pick) return [];
        const id =
          s.name === "claude" && suffix === LARGE_SUFFIX ? `${s.entry.id}${suffix}` : s.entry.id;
        const { longContextWindow: _, ...rest } = s.entry;
        const entry: ModelEntry = { ...rest, id };
        if (displayName !== undefined) entry.displayName = displayName;
        if (pick.window !== undefined) entry.contextWindow = pick.window;
        if (pick.longContext && pick.window !== undefined) entry.maxPromptTokens = pick.window;
        return [{ name: s.name, provider: s.provider, entry, longContext: pick.longContext }];
      });
      const eligible = (name: ProviderName) => served.some((s) => s.name === name);
      const own = this.routes.chain(key)?.filter(eligible);
      return {
        key,
        id: `${model.id}${suffix}`,
        displayName,
        served,
        chain: own && own.length > 0 ? own : model.chain.filter(eligible),
        custom: model.custom || (own !== undefined && own.length > 0),
      };
    });
  }

  /** The `/v1/models` view: one entry per model, with the limits of the provider that will serve it. */
  async listModels(): Promise<ModelEntry[]> {
    return (await this.catalog())
      .filter((model) => !this.routes.isIgnored(model.key))
      .map((model) => {
        const lead = model.served.find((s) => s.name === model.chain[0]) ?? model.served[0];
        if (!lead) return { id: model.id, ownedBy: "conduit" };
        const out: ModelEntry = Object.assign({}, lead.entry, { id: model.id });
        // A request may fail over down the chain, so clients must fit the smallest window in it.
        const chain = model.chain.flatMap((name) => {
          const s = model.served.find((x) => x.name === name);
          return s ? [s] : [];
        });
        const windows = chain.flatMap((s) => {
          const w = s.entry.contextWindow ?? s.provider.settings.contextWindow;
          return w === undefined ? [] : [w];
        });
        if (windows.length > 0) out.contextWindow = Math.min(...windows);
        if (chain.some((s) => s.entry.maxPromptTokens !== undefined)) {
          const budgets = chain.flatMap((s) => {
            const window = s.entry.contextWindow ?? s.provider.settings.contextWindow;
            const budget =
              s.entry.maxPromptTokens ??
              (window === undefined ? undefined : window - (s.entry.maxOutputTokens ?? 0));
            return budget === undefined ? [] : [budget];
          });
          out.maxPromptTokens = Math.min(...budgets);
        }
        return out;
      });
  }

  /** The providers to try for `model`, best first. Never empty. */
  async candidates(model: string): Promise<Candidate[]> {
    const key = this.routes.resolve(model);
    if (this.routes.isIgnored(key)) {
      throw new HttpError(404, `model "${model}" is ignored`, "model_not_found");
    }
    const entry = (await this.catalog()).find((e) => e.key === key);
    if (entry) return this.candidatesFor(entry);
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
   * Candidates for a cataloged model. With a registry wired in, this is one
   * candidate per enabled login of a type the model's chain allows, in the
   * registry's one global priority order: types interleave exactly as the user
   * ranked their individual logins on the Providers page. With no registry (router
   * tests, or a provider with no logins of its own, such as an OpenAI-compatible
   * server), it falls back to one candidate per provider type, in chain order.
   */
  private candidatesFor(entry: CatalogEntry): Candidate[] {
    if (!this.registry) {
      return entry.chain.flatMap((name) => {
        const s = entry.served.find((x) => x.name === name);
        if (!s) return [];
        const candidate: Candidate = { name, provider: s.provider, upstream: s.entry.id };
        if (s.longContext) candidate.longContext = true;
        return [candidate];
      });
    }
    const eligible = new Set(entry.chain);
    const logins = this.registry.store.list().filter((e) => e.enabled && eligible.has(e.type));
    return logins.flatMap((login) => {
      const s = entry.served.find((x) => x.name === login.type);
      if (!s) return [];
      const candidate: Candidate = {
        name: login.type,
        provider: s.provider,
        upstream: s.entry.id,
        loginId: login.id,
      };
      if (s.longContext) candidate.longContext = true;
      return [candidate];
    });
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
    const activity = this.activity.start(
      input.request.model,
      conversationId(input.request.messages),
    );
    let outcome: "done" | "error" = "error";
    try {
      for await (const event of this.run(candidates, input, activity)) {
        if (event.type === "error") outcome = "error";
        else if (event.type === "done") outcome = "done";
        else activity.streaming();
        yield event;
      }
    } finally {
      activity.finish(outcome);
    }
  }

  private async *run(
    candidates: Candidate[],
    input: Omit<TurnInput, "upstreamModel">,
    activity: ActivityHandle,
  ): AsyncIterable<TurnEvent> {
    const inputFor = (c: Candidate): TurnInput => ({
      ...input,
      upstreamModel: c.upstream,
      longContext: c.longContext === true,
      ...(c.loginId === undefined ? {} : { loginId: c.loginId }),
    });
    const holding = (c: Candidate) => c.provider.continues?.(inputFor(c)) ?? false;
    const live = candidates.filter(holding);
    const rest = candidates.filter((c) => !holding(c));
    // A provider (or, with a registry's global order, one specific login) whose logins
    // are all spent goes last: it is still tried, but only once the others fail.
    const ordered = [
      ...live,
      ...rest.filter((c) => !c.provider.unavailable?.(c.loginId)),
      ...rest.filter((c) => c.provider.unavailable?.(c.loginId)),
    ];
    const failures: string[] = [];
    for (const [i, candidate] of ordered.entries()) {
      activity.attempt(candidate.name);
      const stream = candidate.provider.turn(inputFor(candidate));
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
          activity.failed(candidate.name);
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

/** Copilot says "Claude Sonnet 5.5" where Claude Code says "Sonnet 5.5"; every listing uses the latter. */
function shortName(entry: ModelEntry): ModelEntry {
  return entry.displayName?.startsWith("Claude ")
    ? { ...entry, displayName: entry.displayName.slice("Claude ".length) }
    : entry;
}

/** `200000` as `200K`, `1000000` as `1M`. */
function sizeLabel(tokens: number): string {
  return tokens >= 1_000_000
    ? `${Math.round(tokens / 100_000) / 10}M`
    : `${Math.round(tokens / 1000)}K`;
}

/** The router a running server uses: chains and aliases persisted in `models.json`, shared with the web UI. */
export function persistedRouter(
  providers: Providers,
  defaultProvider: ProviderName,
  registry?: ProviderRegistry,
): ModelRouter {
  // Fetched once per process and cached, not awaited: providers use whatever it knows by the
  // time they need it, and fall back to their own guesses until then or if it fails.
  void primeModelsDevCatalog();
  return new ModelRouter(providers, new RouteStore(defaultRoutesPath), defaultProvider, registry);
}
