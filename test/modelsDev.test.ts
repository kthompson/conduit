import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModel } from "../src/providers/openai/client.ts";
import { lookupModelsDev, primeModelsDevCatalog } from "../src/routing/modelsDev.ts";

/** A `fetch` stand-in that answers models.dev's shape without touching the network. */
function fakeFetch(body: unknown, ok = true): typeof fetch {
  return (() =>
    Promise.resolve({
      ok,
      status: ok ? 200 : 500,
      statusText: ok ? "OK" : "Internal Server Error",
      text: () => Promise.resolve(JSON.stringify(body)),
      body: null,
    })) as unknown as typeof fetch;
}

test("indexes a model's context window, output limit and effort levels by its own id", async () => {
  await primeModelsDevCatalog(
    fakeFetch({
      openai: {
        models: {
          "gpt-6-sol": {
            id: "gpt-6-sol",
            limit: { context: 400_000, output: 100_000 },
            reasoning_options: [{ type: "effort", values: ["low", "high"] }],
          },
        },
      },
    }),
    true,
  );
  assert.deepEqual(lookupModelsDev("gpt-6-sol"), {
    contextWindow: 400_000,
    maxOutputTokens: 100_000,
    reasoningEfforts: ["low", "high"],
  });
  // Lookups normalize spelling the same way the rest of conduit keys models.
  assert.deepEqual(lookupModelsDev("GPT-6.SOL"), lookupModelsDev("gpt-6-sol"));
});

test("also matches by the model part of canonical_model_id, for a server that lists it differently", async () => {
  await primeModelsDevCatalog(
    fakeFetch({
      agentrouter: {
        models: {
          "claude-opus-5": {
            id: "claude-opus-5",
            limit: { context: 1_000_000, output: 64_000 },
            canonical_model_id: "anthropic/claude-opus-5",
          },
        },
      },
    }),
    true,
  );
  assert.deepEqual(lookupModelsDev("claude-opus-5"), {
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
  });
});

test("reads image input support from the model's input modalities", async () => {
  await primeModelsDevCatalog(
    fakeFetch({
      vendor: {
        models: {
          seer: { id: "seer", modalities: { input: ["text", "image", "pdf"], output: ["text"] } },
          blind: { id: "blind", modalities: { input: ["text"], output: ["text"] } },
        },
      },
    }),
    true,
  );
  assert.equal(lookupModelsDev("seer")?.supportsImageInput, true);
  assert.equal(lookupModelsDev("blind")?.supportsImageInput, false);
  assert.equal(parseModel({ id: "seer", owned_by: "vendor" })?.supportsImageInput, true);
});

test("skips a model with none of the limits conduit cares about", async () => {
  await primeModelsDevCatalog(fakeFetch({ vendor: { models: { bare: { id: "bare" } } } }), true);
  assert.equal(lookupModelsDev("bare"), undefined);
});

test("a failed fetch is swallowed; lookups just find nothing instead of throwing", async () => {
  await assert.doesNotReject(
    primeModelsDevCatalog(fakeFetch({}, false), true, () => Promise.resolve(undefined)),
  );
  assert.equal(lookupModelsDev("anything"), undefined);
});

test("a failed fetch falls back to the bundled snapshot", async () => {
  await primeModelsDevCatalog(fakeFetch({}, false), true, () =>
    Promise.resolve({
      vendor: { models: { cached: { id: "cached", limit: { context: 8_000 } } } },
    } as never),
  );
  assert.deepEqual(lookupModelsDev("cached"), { contextWindow: 8_000 });
});

test("a server that does not state its own limits falls back to models.dev's, once primed", async () => {
  await primeModelsDevCatalog(
    fakeFetch({
      vendor: {
        models: {
          "some-model": {
            id: "some-model",
            limit: { context: 64_000, output: 8_000 },
            reasoning_options: [{ type: "effort", values: ["low", "high"] }],
          },
        },
      },
    }),
    true,
  );
  assert.deepEqual(parseModel({ id: "some-model", owned_by: "vendor" }), {
    id: "some-model",
    ownedBy: "vendor",
    contextWindow: 64_000,
    maxOutputTokens: 8_000,
    supportedEfforts: ["low", "high"],
  });
  // What the server itself reports always wins over models.dev's guess.
  assert.deepEqual(parseModel({ id: "some-model", owned_by: "vendor", context_length: 32_000 }), {
    id: "some-model",
    ownedBy: "vendor",
    contextWindow: 32_000,
    maxOutputTokens: 8_000,
    supportedEfforts: ["low", "high"],
  });
  // A model models.dev does not know keeps the server's own (lack of) limits.
  assert.deepEqual(parseModel({ id: "unknown-model", owned_by: "vendor" }), {
    id: "unknown-model",
    ownedBy: "vendor",
  });
});

test("a malformed model is skipped without discarding the rest of the live catalog", async () => {
  await primeModelsDevCatalog(
    fakeFetch({
      vendor: {
        models: {
          broken: { id: "broken", reasoning_options: "nope", modalities: { input: "image" } },
          nothing: null,
          fine: { id: "fine", limit: { context: 4_000 } },
        },
      },
    }),
    true,
    () => Promise.reject(new Error("the snapshot must not be needed")),
  );
  assert.deepEqual(lookupModelsDev("fine"), { contextWindow: 4_000 });
});
