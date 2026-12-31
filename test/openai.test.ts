import assert from "node:assert/strict";
import { test } from "node:test";
import { Trace, type TraceRecord } from "../src/capture/recorder.ts";
import type { ChatCompletionRequest } from "../src/openai/types.ts";
import type { OpenAIProvider } from "../src/providers/openai/provider.ts";
import type { ModelEntry, Provider, TurnEvent } from "../src/providers/types.ts";
import { ModelRouter } from "../src/routing/router.ts";
import { RouteStore } from "../src/routing/store.ts";
import { delta, fakeServer, setup, sse } from "./fixtures/openai.ts";

async function run(
  provider: OpenAIProvider,
  model: string,
  request: Partial<ChatCompletionRequest> = {},
  effort?: string,
) {
  await provider.listModels();
  const events: TurnEvent[] = [];
  for await (const e of provider.turn({
    request: { model, messages: [{ role: "user", content: "hi" }], ...request },
    upstreamModel: model,
    effort,
    signal: new AbortController().signal,
    trace: new Trace(false, {} as TraceRecord, undefined),
  })) {
    events.push(e);
  }
  return events;
}

const text = (events: TurnEvent[]) =>
  events.map((e) => (e.type === "text" ? e.delta : "")).join("");

test("lists nothing and starts nothing with no server configured", async () => {
  const { provider } = setup();
  assert.deepEqual(await provider.listModels(), []);
  const events = await run(provider, "llama3");
  assert.equal(events[0]?.type, "error");
  assert.match((events[0] as { message: string }).message, /No OpenAI-compatible server/);
});

test("lists models with their limits, merged across servers by canonical id", async () => {
  const a = await fakeServer(
    [
      { id: "Qwen3.8-27B", owned_by: "local", max_model_len: 32_768 },
      { id: "llama3", owned_by: "ollama" },
    ],
    () => {},
  );
  const b = await fakeServer(
    [
      {
        id: "qwen3-8-27b",
        name: "Qwen 3.8 27B",
        context_length: 131_072,
        top_provider: { max_completion_tokens: 8192 },
      },
      { id: "anthropic/claude-x", supported_reasoning_efforts: ["low", "high"] },
    ],
    () => {},
  );
  const { provider } = setup({ name: "A", baseUrl: a.baseUrl }, { name: "B", baseUrl: b.baseUrl });
  const models = await provider.listModels();
  assert.deepEqual(models, [
    { id: "Qwen3.8-27B", ownedBy: "local", contextWindow: 32_768 },
    { id: "llama3", ownedBy: "ollama" },
    {
      id: "claude-x",
      ownedBy: "openai",
      supportedEfforts: ["low", "high"],
      displayName: "anthropic/claude-x",
    },
  ] satisfies ModelEntry[]);
  assert.ok(provider.owns("qwen3.8-27b"));
  assert.ok(!provider.owns("gpt-6"));
});

test("streams text, reasoning and usage, forwarding a cleaned request", async () => {
  const s = await fakeServer([{ id: "llama3" }], (_req, res) =>
    sse(res, [
      delta({ role: "assistant", reasoning: "hmm" }),
      delta({ content: "Hel" }),
      delta({ content: "lo" }, "stop"),
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]),
  );
  const { provider, registry, entries } = setup({ name: "Local", baseUrl: s.baseUrl, apiKey: "k" });
  const events = await run(
    provider,
    "llama3",
    {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo", reasoning_content: "secret" },
        { role: "user", content: "again" },
      ],
      __copilotMessageSource: "x",
      stream: false,
      temperature: 1,
    },
    "high",
  );
  assert.deepEqual(events, [
    { type: "reasoning", delta: "hmm" },
    { type: "text", delta: "Hel" },
    { type: "text", delta: "lo" },
    {
      type: "done",
      finishReason: "stop",
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    },
  ]);
  const chat = s.received.find((r) => r.path === "/v1/chat/completions");
  assert.equal(chat?.auth, "Bearer k");
  assert.deepEqual(chat?.body, {
    model: "llama3",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "user", content: "again" },
    ],
    stream: true,
    stream_options: { include_usage: true },
    temperature: 1,
    reasoning_effort: "high",
  });
  assert.equal(registry.statusOf(entries[0]!).counters.inputTokens, 10);
});

test("streams parallel tool calls under the server's own ids", async () => {
  const s = await fakeServer([{ id: "llama3" }], (_req, res) =>
    sse(res, [
      delta({
        tool_calls: [{ index: 0, id: "call_a", function: { name: "read", arguments: '{"p":' } }],
      }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }),
      delta({ tool_calls: [{ index: 1, function: { name: "ls", arguments: "{}" } }] }),
      delta({}, "stop"),
    ]),
  );
  const { provider } = setup({ name: "Local", baseUrl: s.baseUrl });
  const events = await run(provider, "llama3");
  assert.deepEqual(events.slice(0, 4), [
    { type: "tool_call_start", index: 0, id: "call_a", name: "read" },
    { type: "tool_call_args", index: 0, delta: '{"p":' },
    { type: "tool_call_args", index: 0, delta: '"x"}' },
    { type: "tool_call_start", index: 1, id: (events[3] as { id: string }).id, name: "ls" },
  ]);
  assert.match((events[3] as { id: string }).id, /^call_/);
  // A server that says `stop` after calling tools still hands the calls to the client.
  assert.equal((events.at(-1) as { finishReason: string }).finishReason, "tool_calls");
});

test("a pinned OpenAI server yields to the next login in the global cross-type order", async () => {
  const first = await fakeServer([{ id: "claude-x" }], (_req, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
    res.end(JSON.stringify({ error: { message: "slow down" } }));
  });
  const last = await fakeServer([{ id: "claude-x" }], (req, res) =>
    sse(res, [delta({ content: `last:${String(req.body?.model)}` }, "stop")]),
  );
  const { provider, store, registry } = setup(
    { name: "OpenAI First", baseUrl: first.baseUrl },
    { name: "OpenAI Last", baseUrl: last.baseUrl },
  );
  store.add({ type: "copilot", name: "Copilot", configDir: "/tmp/conduit-copilot-test" });
  store.move("copilot", "up");
  const copilot: Provider = {
    name: "copilot",
    settings: { effort: undefined, reasoning: "reasoning_content", contextWindow: undefined },
    owns: (model) => model === "claude-x",
    listModels: () => Promise.resolve([{ id: "claude-x", ownedBy: "copilot" }]),
    async *turn() {
      yield { type: "text", delta: "copilot" };
      yield { type: "done", finishReason: "stop", usage: undefined };
    },
    close: () => Promise.resolve(),
  };
  const router = new ModelRouter(
    { openai: provider, copilot },
    new RouteStore(),
    "claude",
    registry,
  );
  const candidates = await router.candidates("claude-x");
  assert.deepEqual(
    candidates.map((candidate) => candidate.loginId),
    ["openai-first", "copilot", "openai-last"],
  );
  const events: TurnEvent[] = [];
  for await (const event of router.turn(candidates, {
    request: { model: "claude-x", messages: [{ role: "user", content: "hi" }] },
    effort: undefined,
    signal: new AbortController().signal,
    trace: new Trace(false, {} as TraceRecord, undefined),
  })) {
    events.push(event);
  }
  assert.equal(text(events), "copilot");
  assert.equal(
    first.received.filter((request) => request.path === "/v1/chat/completions").length,
    1,
  );
  assert.equal(
    last.received.filter((request) => request.path === "/v1/chat/completions").length,
    0,
  );
});

test("a rate-limited server is skipped for the next one listing the model", async () => {
  const limited = await fakeServer([{ id: "Qwen3.8" }], (_req, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
    res.end(JSON.stringify({ error: { message: "slow down" } }));
  });
  const other = await fakeServer([{ id: "llama3" }], () => assert.fail("does not list the model"));
  const spare = await fakeServer([{ id: "qwen3-8" }], (req, res) =>
    sse(res, [delta({ content: `spare:${String(req.body?.model)}` }, "stop")]),
  );
  const { provider, registry, entries } = setup(
    { name: "Limited", baseUrl: limited.baseUrl },
    { name: "Other", baseUrl: other.baseUrl },
    { name: "Spare", baseUrl: spare.baseUrl },
  );
  const events = await run(provider, "Qwen3.8");
  assert.equal(text(events), "spare:qwen3-8");
  const status = registry.statusOf(entries[0]!);
  assert.equal(status.health, "rate_limited");
  assert.ok((status.limitedUntil ?? 0) > Date.now() + 20_000);
});

test("every server failing reports each, keeping the failure kind", async () => {
  const s = await fakeServer([{ id: "m" }], (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "bad key" }));
  });
  const { provider, registry, entries } = setup({ name: "Only", baseUrl: s.baseUrl });
  const [event] = await run(provider, "m");
  assert.deepEqual(event, {
    type: "error",
    message: "401 Unauthorized: bad key",
    failure: { kind: "auth" },
  });
  assert.equal(registry.statusOf(entries[0]!).health, "auth_failed");
});

test("an effort the server refuses is dropped and the request retried", async () => {
  const s = await fakeServer([{ id: "llama3" }], (req, res) => {
    if (req.body?.reasoning_effort !== undefined) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: '"llama3" does not support thinking' } }));
      return;
    }
    sse(res, [delta({ content: "ok" }, "stop")]);
  });
  const { provider } = setup({ name: "Ollama", baseUrl: s.baseUrl });
  assert.equal(text(await run(provider, "llama3", {}, "medium")), "ok");
});

test("an unreachable server is an error, not a crash", async () => {
  const { provider } = setup({ name: "Gone", baseUrl: "http://127.0.0.1:1/v1" });
  const [event] = await run(provider, "m");
  assert.equal(event?.type, "error");
  assert.match((event as { message: string }).message, /Could not reach/);
});

test("the router merges a server's model with another provider's spelling of it", async () => {
  const s = await fakeServer([{ id: "anthropic/claude-sonnet-5.5" }], (req, res) =>
    sse(res, [delta({ content: `from server:${String(req.body?.model)}` }, "stop")]),
  );
  const { provider } = setup({ name: "Proxy", baseUrl: s.baseUrl });
  const claude = {
    name: "claude",
    settings: { effort: undefined, reasoning: "reasoning_content" as const, contextWindow: 1 },
    owns: () => false,
    listModels: () => Promise.resolve([{ id: "claude-sonnet-5-5", ownedBy: "anthropic" }]),
    async *turn(): AsyncIterable<TurnEvent> {
      yield { type: "error", message: "no login" };
    },
    close: () => Promise.resolve(),
  };
  const router = new ModelRouter({ claude, openai: provider }, new RouteStore(), "claude");
  const entry = (await router.catalog()).find((m) => m.key === "claude-sonnet-5-5");
  assert.deepEqual(entry?.chain, ["claude", "openai"]);
  const events: TurnEvent[] = [];
  for await (const e of router.turn(await router.candidates("claude-sonnet-5-5"), {
    request: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] },
    effort: undefined,
    signal: new AbortController().signal,
    trace: new Trace(false, {} as TraceRecord, undefined),
  })) {
    events.push(e);
  }
  assert.equal(text(events), "from server:anthropic/claude-sonnet-5.5");
  assert.ok(provider.owns("anthropic/claude-sonnet-5.5"));
});

test("the store validates and de-duplicates servers", () => {
  const { store } = setup();
  assert.throws(() => store.add({ type: "openai", name: "Bad", baseUrl: "ftp://x" }), /http/);
  const entry = store.add({ type: "openai", name: "A", baseUrl: "http://h/v1/", apiKey: " " });
  assert.equal(entry.type === "openai" && entry.baseUrl, "http://h/v1");
  assert.equal(entry.type === "openai" && entry.apiKey, undefined);
  assert.throws(
    () => store.add({ type: "openai", name: "B", baseUrl: "http://h/v1" }),
    /already uses/,
  );
  store.add({ type: "openai", name: "C", baseUrl: "http://h/v1", apiKey: "other" });
});
