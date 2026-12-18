import assert from "node:assert/strict";
import { test } from "node:test";
import { copilotEnv } from "../src/providers/copilot/runtime.ts";
import { renderHistory } from "../src/providers/copilot/seed.ts";
import { classifyCopilotFailure } from "../src/providers/copilot/translate.ts";

test("renderHistory pairs every call with a result and quotes strays as text", () => {
  const text = renderHistory([
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "a", type: "function", function: { name: "lookup", arguments: "{}" } }],
    },
    { role: "user", content: "never mind" },
    { role: "tool", tool_call_id: "stray", content: "orphan" },
  ]);
  assert.match(text, /\[tool result for lookup \(a\)\]\nThe client did not return a result/);
  assert.match(text, /\[tool result stray\]\norphan/);
  assert.equal(renderHistory([]), "");
});

test("failures are classified as a used-up plan or a logged-out login", () => {
  assert.equal(classifyCopilotFailure("rate_limit", "x")?.kind, "rate_limit");
  assert.equal(classifyCopilotFailure("quota", "Quota exceeded")?.kind, "rate_limit");
  assert.equal(classifyCopilotFailure("authentication", "x")?.kind, "auth");
  assert.equal(classifyCopilotFailure("context_limit", "context too long"), undefined);
});

test("the runtime never inherits variables that would send it back to conduit", () => {
  process.env.COPILOT_PROVIDER_BASE_URL = "http://127.0.0.1:4100";
  process.env.COPILOT_MODEL = "claude-opus-5-5";
  try {
    const env = copilotEnv({ env: { COPILOT_HOME: "/h", COPILOT_PROVIDER_API_KEY: "k" } });
    assert.equal(env.COPILOT_HOME, "/h");
    assert.equal(env.COPILOT_PROVIDER_BASE_URL, undefined);
    assert.equal(env.COPILOT_PROVIDER_API_KEY, undefined);
    assert.equal(env.COPILOT_MODEL, undefined);
  } finally {
    delete process.env.COPILOT_PROVIDER_BASE_URL;
    delete process.env.COPILOT_MODEL;
  }
});
