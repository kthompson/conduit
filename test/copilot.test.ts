import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { fetchCopilotUsage } from "../src/providers/copilot/usage.ts";
import { CopilotProvider } from "../src/providers/copilot/provider.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import { ProviderStore } from "../src/providers/store.ts";
import { fakeCopilot, turn, user } from "./fixtures/copilot.ts";

test("streams text, reasoning and usage for a plain turn, run as a model with no tools of its own", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    const out = await turn(provider, [user("ping")], { effort: "high" });
    assert.equal(out.text, "pong");
    assert.equal(out.reasoning, "thinking");
    assert.equal(out.done?.finishReason, "stop");
    assert.deepEqual(out.done?.usage, {
      prompt_tokens: 100,
      completion_tokens: 7,
      total_tokens: 107,
      prompt_tokens_details: { cached_tokens: 40 },
    });
    const session = fake.created[0]!;
    assert.equal(session.model, "gpt-fake");
    assert.equal(session.reasoningEffort, "high");
    assert.deepEqual(session.availableTools, ["lookup"]);
    assert.equal(session.tools?.[0]?.overridesBuiltInTool, true);
    assert.equal(session.skipCustomInstructions, true);
    assert.equal(session.enableConfigDiscovery, false);
    assert.equal(session.systemMessage?.mode, "replace");
    const decision = await session.onPermissionRequest?.({ kind: "shell" } as never, {
      sessionId: "fake",
    });
    assert.equal((decision as { kind: string }).kind, "reject");
  } finally {
    await provider.close();
  }
});

test("a tool call ends the HTTP turn; the result resumes the same live session", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    const first = await turn(provider, [user('tool lookup {"q":"x"}')]);
    assert.equal(first.done?.finishReason, "tool_calls");
    assert.equal(first.calls.length, 1);
    assert.equal(first.calls[0]?.name, "lookup");
    assert.equal(first.calls[0]?.id, "call-1");
    assert.deepEqual(JSON.parse(first.calls[0]?.args ?? ""), { q: "x" });

    const second = await turn(provider, [
      user('tool lookup {"q":"x"}'),
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call-1", content: "the answer" },
    ]);
    assert.equal(second.text, "got: the answer");
    assert.equal(second.done?.finishReason, "stop");
    assert.equal(fake.created.length, 1);
    assert.equal(fake.launches(), 1);
    // Usage is counted per HTTP turn: the first stopped for tools after the first model call.
    assert.equal(first.done?.usage?.prompt_tokens, 100);
    assert.equal(second.done?.usage?.prompt_tokens, 150);
    assert.equal(second.done?.usage?.completion_tokens, 4);
  } finally {
    await provider.close();
  }
});

test("tool calls that arrive together are handed to the client as one batch", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    const first = await turn(provider, [user("two-tools")]);
    assert.equal(first.done?.finishReason, "tool_calls");
    assert.deepEqual(
      first.calls.map((c) => c.id),
      ["call-a", "call-b"],
    );
    const second = await turn(provider, [
      user("two-tools"),
      {
        role: "assistant",
        content: null,
        tool_calls: first.calls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: c.args },
        })),
      },
      { role: "tool", tool_call_id: "call-a", content: "A" },
      { role: "tool", tool_call_id: "call-b", content: "B" },
    ]);
    assert.equal(second.text, "got: A + B");
  } finally {
    await provider.close();
  }
});

test("a later user message continues the idle session instead of starting another", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    await turn(provider, [user("ping")]);
    const again = await turn(provider, [
      user("ping"),
      { role: "assistant", content: "pong" },
      user("ping"),
    ]);
    assert.equal(again.text, "pong");
    assert.equal(fake.created.length, 1);
  } finally {
    await provider.close();
  }
});

test("earlier history leads the first prompt when a conversation starts cold", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    const out = await turn(provider, [
      user("hello"),
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "old", type: "function", function: { name: "lookup", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "old", content: "result" },
      { role: "assistant", content: "done" },
      user("history"),
    ]);
    const sent = fake.prompts[0] ?? "";
    assert.match(sent, /^Earlier in this conversation/);
    assert.ok(
      sent.indexOf("[user]\nhello") < sent.indexOf("[tool result for lookup (old)]\nresult"),
    );
    assert.ok(sent.endsWith("[user]\nhistory"));
    assert.equal(out.text, `prompt: ${sent}`);
  } finally {
    await provider.close();
  }
});

test("a rate-limited login hands the conversation to the next Copilot login", async () => {
  const limited = fakeCopilot("limited");
  const spare = fakeCopilot("ok");
  const store = new ProviderStore(limited.file("providers.json"));
  store.add({ type: "copilot", name: "Limited", configDir: limited.home });
  store.add({ type: "copilot", name: "Spare", configDir: spare.home });
  const registry = new ProviderRegistry(store, { ...defaultConfig(), copilot: limited.config });
  const provider = new CopilotProvider(limited.config, registry, limited.launch);
  try {
    const out = await turn(provider, [user("hello there")]);
    assert.equal(out.text, "unknown prompt");
    assert.equal(registry.statusOf(store.get("limited")!).health, "rate_limited");
    assert.equal(registry.statusOf(store.get("spare")!).counters.requests, 1);
  } finally {
    await provider.close();
  }
});

test("models carry real limits; disabled ones and the auto router are left out", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    assert.deepEqual(await provider.listModels(), [
      {
        id: "gpt-fake",
        ownedBy: "github-copilot",
        displayName: "GPT Fake",
        supportedEfforts: ["low", "high"],
        contextWindow: 400_000,
        maxOutputTokens: 64_000,
        supportsImageInput: true,
      },
    ]);
    // It claims what its login lists, in any spelling, and nothing else.
    assert.ok(provider.owns("gpt-fake"));
    assert.ok(provider.owns("GPT.Fake"));
    assert.ok(!provider.owns("claude-opus-5"));
    assert.equal(await provider.probe("gpt-fake"), true);
  } finally {
    await provider.close();
  }
});

test("an unsupported effort is dropped once the model's efforts are known", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  try {
    await provider.listModels();
    await turn(provider, [user("ping")], { effort: "medium" });
    assert.equal(fake.created[0]?.reasoningEffort, undefined);
  } finally {
    await provider.close();
  }
});

test("usage reads the account and meters only limited quota buckets", async () => {
  const fake = fakeCopilot();
  const usage = await fetchCopilotUsage(fake.config, fake.launch);
  assert.equal(usage.account?.email, "octocat");
  assert.deepEqual(
    usage.windows.map((w) => [w.label, w.percent]),
    [["Premium requests", 25]],
  );
  assert.equal(usage.windows[0]?.resetsAt, "2030-01-01T00:00:00.000Z");
  assert.deepEqual(fake.disposed, ["ok"]);
});

test("usage reports a logged-out Copilot as no account", async () => {
  const fake = fakeCopilot("anonymous");
  const usage = await fetchCopilotUsage(fake.config, fake.launch);
  assert.equal(usage.account, undefined);
  assert.match(usage.error ?? "", /copilot login/);
});

test("with no Copilot login there is no Copilot process: no models, and a clear error for a request", async () => {
  const fake = fakeCopilot();
  const store = new ProviderStore(fake.file("providers.json"));
  const registry = new ProviderRegistry(store, { ...defaultConfig(), copilot: fake.config });
  const provider = new CopilotProvider(fake.config, registry, fake.launch);
  try {
    assert.deepEqual(await provider.listModels(), []);
    const out = await turn(provider, [user("ping")]);
    assert.match(out.error?.message ?? "", /No copilot login is configured.*web UI/);
    assert.equal(fake.launches(), 0);
  } finally {
    await provider.close();
  }
});

test("a runtime that will not start fails the turn", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, () =>
    Promise.reject(new Error("could not run copilot")),
  );
  try {
    const out = await turn(provider, [user("ping")]);
    assert.match(out.error?.message ?? "", /could not run copilot/);
  } finally {
    await provider.close();
  }
});

test("a client that disconnects mid-turn closes the session and shuts its runtime down", async () => {
  const fake = fakeCopilot();
  const provider = new CopilotProvider(fake.config, undefined, fake.launch);
  const aborter = new AbortController();
  try {
    // Disconnecting while the session is still starting must not leave a runtime behind.
    const pending = turn(provider, [user("ping")], { signal: aborter.signal });
    aborter.abort();
    const out = await pending;
    assert.match(out.error?.message ?? "", /client disconnected/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(fake.disposed, ["ok"]);
  } finally {
    await provider.close();
  }
});
