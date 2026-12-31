import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Trace, type TraceRecord } from "../src/capture/recorder.ts";
import type { ProviderName } from "../src/config.ts";
import type { ModelEntry, Provider, TurnEvent, TurnFailure } from "../src/providers/types.ts";
import { ModelRouter } from "../src/routing/router.ts";
import { RouteStore } from "../src/routing/store.ts";

interface Script {
  /** The turn fails with this before saying anything. */
  error?: { message: string; failure?: TurnFailure };
  /** Claims the conversation as already live here. */
  holds?: boolean;
  /** Every login is spent, so the provider asks to go last. */
  unavailable?: boolean;
  /** These specific logins fail with a rate limit; others of this type succeed. */
  failLogins?: ReadonlySet<string>;
}

/** A provider that lists `models`, and answers with its name and the model id it was given. */
function fake(name: ProviderName, models: ModelEntry[], script: Script = {}) {
  const calls: string[] = [];
  const provider: Provider = {
    name,
    settings: { effort: undefined, reasoning: "reasoning_content", contextWindow: 100_000 },
    owns: (model) => models.some((m) => m.id === model),
    listModels: () => Promise.resolve(models),
    continues: () => script.holds === true,
    unavailable: () => script.unavailable === true,
    async *turn(input) {
      calls.push(`${input.loginId ?? name}:${input.upstreamModel}`);
      if (script.failLogins?.has(input.loginId ?? "")) {
        yield {
          type: "error",
          message: `${input.loginId} is rate limited`,
          failure: { kind: "rate_limit" },
        };
        return;
      }
      if (script.error) {
        yield { type: "error", message: script.error.message, failure: script.error.failure };
        return;
      }
      yield { type: "text", delta: `${name}:${input.upstreamModel}` };
      yield { type: "done", finishReason: "stop", usage: undefined };
    },
    close: () => Promise.resolve(),
  };
  return { provider, calls };
}

const entry = (id: string, extra: Partial<ModelEntry> = {}): ModelEntry => ({
  id,
  ownedBy: "x",
  ...extra,
});

async function run(router: ModelRouter, model: string, signal = new AbortController().signal) {
  const events: TurnEvent[] = [];
  const input = {
    request: { model, messages: [{ role: "user" as const, content: "hi" }] },
    effort: undefined,
    signal,
    trace: new Trace(false, {} as TraceRecord, undefined),
  };
  for await (const e of router.turn(await router.candidates(model), input)) events.push(e);
  return events;
}

const text = (events: TurnEvent[]) =>
  events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");

function setup(scripts: Partial<Record<ProviderName, Script>> = {}) {
  const claude = fake(
    "claude",
    [entry("claude-sonnet-5-5", { displayName: "Sonnet 5.5", contextWindow: 1_000_000 })],
    scripts.claude,
  );
  const codex = fake("codex", [entry("gpt-6-sol")], scripts.codex);
  const copilot = fake(
    "copilot",
    [
      entry("claude-sonnet-5.5", { contextWindow: 1_000_000 }),
      entry("gpt-6-sol"),
      entry("gemini-4-neon"),
    ],
    scripts.copilot,
  );
  const routes = new RouteStore();
  const providers = { claude: claude.provider, codex: codex.provider, copilot: copilot.provider };
  return { router: new ModelRouter(providers, routes, "claude"), routes, claude, codex, copilot };
}

test("spellings of one model merge, led by its native provider", async () => {
  const { router } = setup();
  const catalog = await router.catalog();
  const sonnet = catalog.find((m) => m.key === "claude-sonnet-5-5");
  assert.equal(sonnet?.id, "claude-sonnet-5-5");
  assert.deepEqual(sonnet?.chain, ["claude", "copilot"]);
  assert.deepEqual(catalog.find((m) => m.key === "gpt-6-sol")?.chain, ["codex", "copilot"]);
  // A model only one provider serves has a chain of one.
  assert.deepEqual(catalog.find((m) => m.key === "gemini-4-neon")?.chain, ["copilot"]);
  assert.equal(catalog.length, 3);
});

test("/v1/models lists a merged model once, with the smallest window in its chain", async () => {
  const claude = fake("claude", [entry("claude-sonnet-5-5", { contextWindow: 1_000_000 })]);
  const copilot = fake("copilot", [entry("claude-sonnet-5.5", { contextWindow: 936_000 })]);
  const router = new ModelRouter(
    { claude: claude.provider, copilot: copilot.provider },
    new RouteStore(),
    "claude",
  );
  assert.deepEqual(
    (await router.listModels()).map((m) => [m.id, m.contextWindow]),
    [["claude-sonnet-5-5", 936_000]],
  );
});

test("each context tier is its own model, named for it, served by those that can hold it", async () => {
  const claude = fake("claude", [
    entry("claude-sonnet-5-5", { displayName: "Sonnet 5.5", contextWindow: 1_000_000 }),
  ]);
  const copilot = fake("copilot", [
    entry("claude-sonnet-5.5", { contextWindow: 200_000, longContextWindow: 936_000 }),
  ]);
  const router = new ModelRouter(
    { claude: claude.provider, copilot: copilot.provider },
    new RouteStore(),
    "claude",
  );
  assert.deepEqual(
    (await router.listModels()).map((m) => [m.id, m.displayName, m.contextWindow]),
    [
      ["claude-sonnet-5-5", "Sonnet 5.5 (200K)", 200_000],
      ["claude-sonnet-5-5[1m]", "Sonnet 5.5 (1M)", 936_000],
    ],
  );
  const tiers = async (model: string) =>
    (await router.candidates(model)).map((c) => [c.name, c.upstream, c.longContext === true]);
  assert.deepEqual(await tiers("claude-sonnet-5-5"), [
    ["claude", "claude-sonnet-5-5", false],
    ["copilot", "claude-sonnet-5.5", false],
  ]);
  assert.deepEqual(await tiers("claude-sonnet-5-5[1m]"), [
    ["claude", "claude-sonnet-5-5[1m]", false],
    ["copilot", "claude-sonnet-5.5", true],
  ]);
});

test("a provider too small for a tier is left out of it", async () => {
  const claude = fake("claude", [entry("claude-sonnet-5-5", { contextWindow: 1_000_000 })]);
  const copilot = fake("copilot", [entry("claude-sonnet-5.5", { contextWindow: 200_000 })]);
  const router = new ModelRouter(
    { claude: claude.provider, copilot: copilot.provider },
    new RouteStore(),
    "claude",
  );
  assert.deepEqual(
    (await router.candidates("claude-sonnet-5-5[1m]")).map((c) => c.name),
    ["claude"],
  );
});

test("a model is named the same whichever provider lists it", async () => {
  const copilot = fake("copilot", [entry("claude-opus-5.6", { displayName: "Claude Opus 5.6" })]);
  const router = new ModelRouter({ copilot: copilot.provider }, new RouteStore(), "copilot");
  assert.equal((await router.listModels())[0]?.displayName, "Opus 5.6");
});

test("each provider is called by its own spelling of the model", async () => {
  const { router } = setup();
  const picked = await router.candidates("Claude-Sonnet-5.5");
  assert.deepEqual(
    picked.map((c) => [c.name, c.upstream]),
    [
      ["claude", "claude-sonnet-5-5"],
      ["copilot", "claude-sonnet-5.5"],
    ],
  );
});

test("ignored models are omitted from listings and cannot be requested", async () => {
  const { router, routes } = setup();
  routes.setIgnored("gpt-6-sol", true);
  assert.deepEqual(
    (await router.listModels()).map((model) => model.id),
    ["claude-sonnet-5-5", "gemini-4-neon"],
  );
  await assert.rejects(router.candidates("gpt-6-sol"), /is ignored/);
  routes.setIgnored("gpt-6-sol", false);
  assert.equal((await router.candidates("gpt-6-sol")).length, 2);
});

test("a custom chain reorders providers, and can leave one out", async () => {
  const { router, routes } = setup();
  routes.setChain("gpt-6-sol", ["copilot", "codex"]);
  assert.deepEqual(
    (await router.candidates("gpt-6-sol")).map((c) => c.name),
    ["copilot", "codex"],
  );
  routes.setChain("gpt-6-sol", ["copilot"]);
  assert.deepEqual(
    (await router.candidates("gpt-6-sol")).map((c) => c.name),
    ["copilot"],
  );
  routes.clearChain("gpt-6-sol");
  assert.deepEqual(
    (await router.candidates("gpt-6-sol")).map((c) => c.name),
    ["codex", "copilot"],
  );
});

test("an alias sends another name to the model it means", async () => {
  const { router, routes } = setup();
  routes.addAlias("sonnet-latest", "claude-sonnet-5-5");
  assert.equal((await router.candidates("sonnet-latest"))[0]?.upstream, "claude-sonnet-5-5");
});

test("a model nobody lists goes to whoever owns it, else the default provider", async () => {
  const { router } = setup();
  assert.deepEqual(
    (await router.candidates("mystery")).map((c) => [c.name, c.upstream]),
    [["claude", "mystery"]],
  );
});

test("a rate-limited or logged-out provider hands the request to the next in the chain", async () => {
  const { router, codex, copilot } = setup({
    codex: { error: { message: "limit", failure: { kind: "rate_limit" } } },
  });
  assert.equal(text(await run(router, "gpt-6-sol")), "copilot:gpt-6-sol");
  assert.equal(codex.calls.length, 1);
  assert.equal(copilot.calls.length, 1);
});

test("a provider that fails to start, or has no login, also hands over", async () => {
  const { router } = setup({ claude: { error: { message: "No claude login is configured" } } });
  assert.equal(text(await run(router, "claude-sonnet-5-5")), "copilot:claude-sonnet-5.5");
});

test("when every provider fails, the error names each of them", async () => {
  const { router } = setup({
    claude: { error: { message: "no login" } },
    copilot: { error: { message: "limit", failure: { kind: "rate_limit", resetsAt: 5 } } },
  });
  const events = await run(router, "claude-sonnet-5-5");
  assert.equal(events.length, 1);
  const error = events[0];
  assert.equal(error?.type, "error");
  if (error?.type === "error") {
    assert.equal(error.message, "claude: no login; copilot: limit");
    assert.deepEqual(error.failure, { kind: "rate_limit", resetsAt: 5 });
  }
});

test("a single provider's error is passed through untouched", async () => {
  const { router } = setup({ copilot: { error: { message: "boom" } } });
  const events = await run(router, "gemini-4-neon");
  assert.deepEqual(events, [{ type: "error", message: "boom", failure: undefined }]);
});

test("a client that has gone away does not trigger another provider", async () => {
  const { router, copilot } = setup({ claude: { error: { message: "closed" } } });
  const aborter = new AbortController();
  aborter.abort();
  await run(router, "claude-sonnet-5-5", aborter.signal);
  assert.equal(copilot.calls.length, 0);
});

test("a provider with every login spent is tried last, without being skipped", async () => {
  const spent = setup({ claude: { unavailable: true } });
  assert.equal(text(await run(spent.router, "claude-sonnet-5-5")), "copilot:claude-sonnet-5.5");
  assert.equal(spent.claude.calls.length, 0);

  const both = setup({ claude: { unavailable: true }, copilot: { error: { message: "down" } } });
  assert.equal(text(await run(both.router, "claude-sonnet-5-5")), "claude:claude-sonnet-5-5");
});

test("a conversation live on a later provider goes back to it first", async () => {
  const { router, claude, copilot } = setup({ copilot: { holds: true } });
  assert.equal(text(await run(router, "claude-sonnet-5-5")), "copilot:claude-sonnet-5.5");
  assert.equal(claude.calls.length, 0);
  assert.equal(copilot.calls.length, 1);
});

test("with a registry, logins of different types interleave in one global order", async () => {
  // Claude - Work, Copilot, Claude - Personal: exactly the arrangement issue #24 asked for,
  // which grouping by provider type (the chain alone) can never produce.
  const claude = fake(
    "claude",
    [entry("claude-sonnet-5-5", { displayName: "Sonnet 5.5", contextWindow: 1_000_000 })],
    { failLogins: new Set(["claude-work"]) },
  );
  const copilot = fake("copilot", [entry("claude-sonnet-5.5", { contextWindow: 1_000_000 })]);
  // A minimal stand-in: router.candidates() only ever reads registry.store.list().
  const logins = [
    { id: "claude-work", type: "claude", enabled: true },
    { id: "copilot", type: "copilot", enabled: true },
    { id: "claude-personal", type: "claude", enabled: true },
  ];
  const registry = {
    store: { list: () => logins },
  } as unknown as ConstructorParameters<typeof ModelRouter>[3];
  const router = new ModelRouter(
    { claude: claude.provider, copilot: copilot.provider },
    new RouteStore(),
    "claude",
    registry,
  );
  const candidates = await router.candidates("claude-sonnet-5-5");
  assert.deepEqual(
    candidates.map((c) => c.loginId),
    ["claude-work", "copilot", "claude-personal"],
  );
  // claude-work fails, so it tries Copilot next - not claude-personal, even though
  // claude-personal is the same type as the one that just failed.
  const events = await run(router, "claude-sonnet-5-5");
  assert.equal(text(events), "copilot:claude-sonnet-5.5");
  assert.deepEqual(claude.calls, ["claude-work:claude-sonnet-5-5"]);
  assert.deepEqual(copilot.calls, ["copilot:claude-sonnet-5.5"]);
});

test("a provider that cannot list its models does not hide the others", async () => {
  const { provider } = fake("claude", [entry("claude-a")]);
  const broken: Provider = { ...provider, listModels: () => Promise.reject(new Error("no codex")) };
  const router = new ModelRouter({ claude: provider, codex: broken }, new RouteStore(), "claude");
  assert.deepEqual(
    (await router.listModels()).map((m) => m.id),
    ["claude-a"],
  );
});

test("chains and aliases persist, and bad ones are refused", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "conduit-routes-")), "models.json");
  const store = new RouteStore(file);
  store.setChain("gpt-6-sol", ["copilot", "codex"]);
  store.addAlias("Sonnet.Latest", "claude-sonnet-5.5");
  store.setIgnored("gemini-4-neon", true);
  const again = new RouteStore(file);
  assert.deepEqual(again.chain("gpt-6-sol"), ["copilot", "codex"]);
  assert.equal(again.resolve("sonnet-latest"), "claude-sonnet-5-5");
  assert.equal(again.isIgnored("gemini-4-neon"), true);
  assert.throws(() => again.setChain("gpt-6-sol", []), /at least one/);
  assert.throws(() => again.addAlias("claude-sonnet-5.5", "claude-sonnet-5-5"), /same model/);
  assert.throws(() => again.addAlias("other", "sonnet-latest"), /itself an alias/);
  again.removeAlias("sonnet-latest");
  assert.equal(new RouteStore(file).resolve("sonnet-latest"), "sonnet-latest");
});
