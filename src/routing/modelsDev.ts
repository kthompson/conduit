import { log } from "../log.ts";
import { canonicalId } from "./canonical.ts";

const SOURCE_URL = "https://models.dev/api.json";
const FETCH_TIMEOUT_MS = 10_000;

/** What models.dev reports for one model: its limits, effort levels and whether it takes images. */
export interface ModelsDevLimits {
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEfforts?: string[];
  supportsImageInput?: boolean;
}

let index: Map<string, ModelsDevLimits> | undefined;
let loading: Promise<void> | undefined;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The `values` of a model's `effort` reasoning option, if it has one. */
function reasoningEfforts(options: unknown): string[] | undefined {
  if (!Array.isArray(options)) return undefined;
  for (const option of options) {
    const o = record(option);
    if (o?.type !== "effort") continue;
    const values = o.values;
    if (Array.isArray(values) && values.every((v) => typeof v === "string")) {
      return values;
    }
  }
  return undefined;
}

/** Every spelling `model`'s id matches: its own id, and the model part of its `canonical_model_id`. */
function keysFor(model: Record<string, unknown>): string[] {
  const keys: string[] = [];
  if (typeof model.id === "string" && model.id.length > 0) keys.push(canonicalId(model.id));
  const canonicalModelId = model.canonical_model_id;
  if (typeof canonicalModelId === "string" && canonicalModelId.length > 0) {
    const name = canonicalModelId.slice(canonicalModelId.lastIndexOf("/") + 1);
    keys.push(canonicalId(name));
  }
  return keys;
}

/** Builds the id-to-limits index from models.dev's `{ [provider]: { models: { [id]: {...} } } }` shape. */
function buildIndex(raw: unknown): Map<string, ModelsDevLimits> {
  const out = new Map<string, ModelsDevLimits>();
  const providers = record(raw);
  if (!providers) return out;
  for (const provider of Object.values(providers)) {
    const models = record(record(provider)?.models);
    if (!models) continue;
    for (const value of Object.values(models)) {
      const model = record(value);
      if (!model) continue;
      const limit = record(model.limit);
      const entry: ModelsDevLimits = {};
      if (typeof limit?.context === "number" && limit.context > 0) {
        entry.contextWindow = limit.context;
      }
      if (typeof limit?.output === "number" && limit.output > 0) {
        entry.maxOutputTokens = limit.output;
      }
      const efforts = reasoningEfforts(model.reasoning_options);
      if (efforts) entry.reasoningEfforts = efforts;
      const input = record(model.modalities)?.input;
      if (Array.isArray(input) && input.every((m) => typeof m === "string")) {
        entry.supportsImageInput = input.includes("image");
      }
      if (Object.keys(entry).length === 0) continue;
      // The first provider to claim a spelling wins; later providers rarely disagree on a model's own limits.
      for (const key of keysFor(model)) if (!out.has(key)) out.set(key, entry);
    }
  }
  return out;
}

async function load(fetchImpl: typeof fetch): Promise<void> {
  const res = await fetchImpl(SOURCE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  index = buildIndex(await res.json());
}

/**
 * Fetches and caches the models.dev catalog so every lookup in the process reuses it instead of
 * refetching per request. Call once at startup; a lookup made before this resolves, or if it
 * fails, simply finds nothing and callers fall back to their own guesses.
 */
export function primeModelsDevCatalog(
  fetchImpl: typeof fetch = fetch,
  force = false,
): Promise<void> {
  if (force) loading = undefined;
  loading ??= load(fetchImpl).catch((error: unknown) => {
    log.warn("could not load the models.dev catalog", { error: String(error) });
  });
  return loading;
}

/** The limits models.dev reports for `model`, if the catalog has been primed and knows it. */
export function lookupModelsDev(model: string): ModelsDevLimits | undefined {
  return index?.get(canonicalId(model));
}
