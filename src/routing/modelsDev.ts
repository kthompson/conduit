import { Models, type ProviderMap } from "@opencode-ai/models";
import { z } from "zod";
import { log } from "../log.ts";
import { canonicalId } from "./canonical.ts";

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

/** A field that is simply absent when it is missing or the wrong type, instead of failing the model. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

const effortOption = z.object({ type: z.literal("effort"), values: z.array(z.unknown()) });

// The client only types the response; it never checks it. Each model is validated here so a
// malformed one is skipped on its own instead of throwing away the whole live catalog.
const modelSchema = z.object({
  id: lenient(z.string().min(1)),
  canonical_model_id: lenient(z.string().min(1)),
  limit: lenient(
    z.object({
      context: lenient(z.number().positive()),
      output: lenient(z.number().positive()),
    }),
  ),
  reasoning_options: lenient(z.array(z.unknown())),
  modalities: lenient(z.object({ input: lenient(z.array(z.string())) })),
});

const providerSchema = z.object({ models: z.record(z.string(), z.unknown()) });

type Model = z.infer<typeof modelSchema>;

/** The effort levels of a model's first well-formed `effort` reasoning option, if it has one. */
function reasoningEfforts(model: Model): string[] | undefined {
  for (const option of model.reasoning_options ?? []) {
    const parsed = effortOption.safeParse(option);
    if (parsed.success) {
      return parsed.data.values.filter((v): v is string => typeof v === "string");
    }
  }
  return undefined;
}

/** Every spelling `model`'s id matches: its own id, and the model part of its `canonical_model_id`. */
function keysFor(model: Model): string[] {
  const keys: string[] = [];
  if (model.id) keys.push(canonicalId(model.id));
  const canonicalModelId = model.canonical_model_id;
  if (canonicalModelId) {
    keys.push(canonicalId(canonicalModelId.slice(canonicalModelId.lastIndexOf("/") + 1)));
  }
  return keys;
}

/** Builds the id-to-limits index from models.dev's `{ [provider]: { models: { [id]: model } } }`. */
function buildIndex(providers: ProviderMap): Map<string, ModelsDevLimits> {
  const out = new Map<string, ModelsDevLimits>();
  for (const raw of Object.values(providers)) {
    const provider = providerSchema.safeParse(raw);
    if (!provider.success) continue;
    for (const value of Object.values(provider.data.models)) {
      const parsed = modelSchema.safeParse(value);
      if (!parsed.success) continue;
      const model = parsed.data;
      const entry: ModelsDevLimits = {};
      if (model.limit?.context) entry.contextWindow = model.limit.context;
      if (model.limit?.output) entry.maxOutputTokens = model.limit.output;
      const efforts = reasoningEfforts(model);
      if (efforts) entry.reasoningEfforts = efforts;
      if (model.modalities?.input) {
        entry.supportsImageInput = model.modalities.input.includes("image");
      }
      if (Object.keys(entry).length === 0) continue;
      // The first provider to claim a spelling wins; later providers rarely disagree on a model's own limits.
      for (const key of keysFor(model)) if (!out.has(key)) out.set(key, entry);
    }
  }
  return out;
}

/** The copy of the catalog bundled with `@opencode-ai/models`, at most about a day old. */
async function bundledSnapshot(): Promise<ProviderMap> {
  return (await import("@opencode-ai/models/snapshot")).providers;
}

async function load(
  fetchImpl: typeof fetch,
  fallback: () => Promise<ProviderMap | undefined>,
): Promise<void> {
  try {
    const client = Models.make({ fetch: fetchImpl });
    index = buildIndex(await client.providers({ signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }));
  } catch (error) {
    log.warn("could not load the models.dev catalog; using the bundled snapshot", {
      error: String(error),
    });
    const providers = await fallback();
    if (providers) index = buildIndex(providers);
  }
}

/**
 * Fetches and caches the models.dev catalog so every lookup in the process reuses it instead of
 * refetching per request, falling back to the snapshot bundled with `@opencode-ai/models` when the
 * network fails. Call once at startup; a lookup made before this resolves, or if both fail,
 * simply finds nothing and callers fall back to their own guesses.
 */
export function primeModelsDevCatalog(
  fetchImpl: typeof fetch = fetch,
  force = false,
  fallback: () => Promise<ProviderMap | undefined> = bundledSnapshot,
): Promise<void> {
  if (force) loading = undefined;
  loading ??= load(fetchImpl, fallback).catch((error: unknown) => {
    log.warn("could not load the models.dev catalog", { error: String(error) });
  });
  return loading;
}

/** The limits models.dev reports for `model`, if the catalog has been primed and knows it. */
export function lookupModelsDev(model: string): ModelsDevLimits | undefined {
  return index?.get(canonicalId(model));
}
