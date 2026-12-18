import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalId, defaultChain, nativeProvider } from "../src/routing/canonical.ts";

test("spellings of one model share a canonical id", () => {
  assert.equal(canonicalId("claude-sonnet-5.5"), "claude-sonnet-5-5");
  assert.equal(canonicalId("Claude-Sonnet-5-5"), "claude-sonnet-5-5");
  assert.equal(canonicalId("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
  assert.equal(canonicalId("claude-haiku-4.5"), "claude-haiku-4-5");
  assert.equal(canonicalId(" gpt-5.3-codex "), "gpt-5-3-codex");
});

test("different models do not collapse into each other", () => {
  assert.notEqual(canonicalId("claude-sonnet-5"), canonicalId("claude-sonnet-5.5"));
  assert.notEqual(canonicalId("gpt-6-sol"), canonicalId("gpt-6-luna"));
});

test("a model's native provider is judged from its id", () => {
  assert.equal(nativeProvider("claude-opus-5-5"), "claude");
  assert.equal(nativeProvider("gpt-6-sol"), "codex");
  assert.equal(nativeProvider("o3-mini"), "codex");
  assert.equal(nativeProvider("gemini-4-neon"), undefined);
});

test("the default chain puts the native provider first, then Copilot", () => {
  assert.deepEqual(defaultChain("claude-opus-5-5", ["copilot", "claude"]), ["claude", "copilot"]);
  assert.deepEqual(defaultChain("gpt-6-sol", ["copilot", "codex"]), ["codex", "copilot"]);
  assert.deepEqual(defaultChain("gemini-4-neon", ["copilot"]), ["copilot"]);
  // A native provider that does not serve the model is simply absent.
  assert.deepEqual(defaultChain("claude-opus-5-5", ["copilot"]), ["copilot"]);
});
