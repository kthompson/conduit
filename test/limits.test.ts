import assert from "node:assert/strict";
import { test } from "node:test";
import { knownLimits } from "../src/providers/claude/limits.ts";
import { primeModelsDevCatalog } from "../src/routing/modelsDev.ts";
import { promptBudget } from "../src/setup-copilot.ts";

/** A `fetch` stand-in that answers models.dev's shape without touching the network. */
function fakeFetch(body: unknown): typeof fetch {
  return (() =>
    Promise.resolve({
      ok: true,
      status: 200,
      statusText: "OK",
      text: () => Promise.resolve(JSON.stringify(body)),
      body: null,
    })) as unknown as typeof fetch;
}

test("knows measured limits for current and legacy models", () => {
  assert.deepEqual(knownLimits("claude-opus-5-5"), {
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  });
  assert.deepEqual(knownLimits("claude-fable-5-1"), {
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
  });
  assert.deepEqual(knownLimits("claude-sonnet-4-6"), {
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
  });
  assert.equal(knownLimits("not-a-model"), undefined);
});

test("[1m] lifts the window to 1M and leaves output alone", () => {
  assert.deepEqual(knownLimits("claude-sonnet-4-6[1m]"), {
    contextWindow: 1_000_000,
    maxOutputTokens: 32_000,
  });
  assert.equal(knownLimits("claude-opus-5-5[1m]")?.contextWindow, 1_000_000);
});

test("copilot prompt budget is the window minus reserved output", () => {
  assert.equal(promptBudget(knownLimits("claude-opus-5-5")!), 872_000);
  assert.equal(promptBudget(knownLimits("claude-haiku-4-5-20251001")!), 168_000);
  assert.equal(promptBudget({ contextWindow: undefined, maxOutputTokens: 8000 }), null);
});

test("models.dev's numbers take over the guessed table once primed, and the guess stands for a model it does not know", async () => {
  await primeModelsDevCatalog(
    fakeFetch({
      anthropic: {
        models: {
          "claude-opus-5-5": {
            id: "claude-opus-5-5",
            limit: { context: 1_200_000, output: 100_000 },
          },
        },
      },
    }),
    true,
  );
  assert.deepEqual(knownLimits("claude-opus-5-5"), {
    contextWindow: 1_200_000,
    maxOutputTokens: 100_000,
  });
  assert.deepEqual(knownLimits("claude-sonnet-4-6"), {
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
  });
});
