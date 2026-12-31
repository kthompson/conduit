# <img src="docs/images/conduit-logo.svg" width="32" height="32" alt="" /> Conduit

An OpenAI-compatible endpoint backed by your agent subscriptions. Point a harness you like
(GitHub Copilot, or anything that speaks Chat Completions) at conduit, and Claude answers
through your Claude Code login and, if you turn them on, GPT models answer through your Codex
(ChatGPT) login, any model your GitHub Copilot plan includes answers through your Copilot
login, and any OpenAI-compatible server you add (Ollama, LM Studio, vLLM, OpenRouter, ...) serves
its own models. Each request goes to the provider that owns the model it names.

![Conduit routes OpenAI-compatible chat requests to the provider that serves the requested model.](docs/images/conduit-architecture.png)

The agent acts as a **model** here, not an agent. Claude Code's, Codex's and Copilot's built-in
tools are turned off or contained. The harness's tools are exposed to the model (to Claude
through an in-process MCP server, to Codex as dynamic tools, to Copilot as custom tools), and
every tool call goes back to the harness as an ordinary `tool_calls` response for it to run.

## Features

- **OpenAI-compatible API.** `POST /v1/chat/completions` (streaming and non-streaming, with
  optional usage reporting), `GET /v1/models`, and `GET /health`. The `/v1` prefix is optional.
- **Subscription-backed.** Requests run through your own Claude Code login; the Anthropic API
  key is stripped from the environment so usage goes to your plan.
- **Three providers, one endpoint.** Claude (Claude Code), Codex (`codex app-server`) and GitHub
  Copilot (the Copilot SDK). `/v1/models` lists all of them. A model several providers serve is
  listed once and fails over down a chain of them. They share the same session handling,
  failover between logins and usage tracking.
- **Any OpenAI-compatible server.** Add Ollama, LM Studio, vLLM, llama.cpp, OpenRouter or any
  other server that speaks Chat Completions by base URL and API key. Its models merge with the
  same models from the other providers and fail over like them.
- **Harness tools, not Claude's.** Claude Code's built-in tools are disabled. The harness's
  tools reach Claude over an in-process MCP server and come back as standard `tool_calls`.
- **Warm sessions.** One live agent process per conversation, so tool round trips and
  follow-up turns keep the prompt cache warm. Idle sessions expire and the number of live
  processes is capped.
- **Resumable history.** After a restart, model switch or edited history, earlier turns are
  replayed into a fresh process as real turns, so the conversation carries on.
- **Any model, with effort control.** Claude full ids or aliases (`opus`, `sonnet`, `haiku`) and
  Codex models such as `gpt-5.6-terra`, and whatever Copilot lists. Set effort per
  request, with a `:effort` model suffix, or in config.
- **Streamed thinking.** Returned as `reasoning_content`, inline `<think>` tags, or dropped.
- **Isolated by default.** Your CLAUDE.md, hooks, plugins and MCP servers stay out of the model.
  Codex runs against a throwaway `CODEX_HOME` that holds only your login, so its config, MCP
  servers and plugins stay out too. Copilot runs with only the harness's tools and every
  permission request refused.
- **Optional API key.** Set `server.api_key` to require a bearer token on every request.
- **Capture and mock mode.** Record any client's traffic as JSON, or test a harness against a
  free mock model.
- **Copilot Desktop setup.** `conduit setup copilot` registers conduit's models, with real
  context windows, output caps and reasoning efforts.

## Quick start

```bash
pnpm install
node src/cli.ts doctor        # Claude Code reachable? Which login and models?
node src/cli.ts serve         # http://127.0.0.1:4100
```

Requires Node 24+ (conduit runs its TypeScript directly) and a Claude Code login: run
`claude` once and sign in. For Codex, install the [Codex CLI](https://github.com/openai/codex),
run `codex login`, then add a Codex provider in the web UI (below). For GitHub Copilot, sign in
with `copilot login` (or set `GH_TOKEN`) and add a GitHub Copilot provider the same way. There is
nothing to enable in config.

```bash
curl -N http://127.0.0.1:4100/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-5-5","stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

## Using it from GitHub Copilot

This is Copilot as a client of conduit. For Copilot as one of conduit's providers, see
[GitHub Copilot as a provider](#github-copilot-as-a-provider).

Copilot CLI (and the runtime built on its SDK) reads its BYOK provider from the environment:

```bash
export COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:4100
export COPILOT_MODEL=claude-opus-5-5
export COPILOT_PROVIDER_API_KEY=anything   # must match server.api_key, if set
copilot
```

conduit serves both `/v1/chat/completions` and `/chat/completions`, so the base URL can
carry `/v1` or not. For other surfaces, such as Copilot Desktop, run `conduit capture` first
(below) to see exactly what the client sends.

## Commands

| Command                 | What it does                                                 |
| ----------------------- | ------------------------------------------------------------ |
| `conduit serve`         | Serve Chat Completions backed by Claude Code, Codex, Copilot |
| `conduit capture`       | Serve the **mock** model and record every exchange to JSON   |
| `conduit models`        | List the models your logins can use                          |
| `conduit doctor`        | Check Claude Code, Codex and Copilot, auth source and models |
| `conduit init`          | Write the example config to `~/.config/conduit/config.toml`  |
| `conduit setup copilot` | Register conduit's models in Copilot Desktop (see below)     |

Flags: `-c/--config`, `-p/--port`, `-H/--host`, `--provider claude|codex|copilot|mock`, `--capture [dir]`, `-v`.
`--provider` only decides where model ids no provider recognizes go.

### Capture and test mode

`conduit capture` swaps the real providers for a mock model and writes one JSON file per HTTP
exchange, holding the request (secrets redacted), the response chunks, and timing. Point
a harness at it to learn its wire behavior for free. Requests to routes conduit does not
implement are recorded too, so you can see what a client probes for.

The mock reports what it received (roles, system prompt size, tools, params). Send
`/tool <name> {json}` to make it call one of the harness's tools, and it reports the
results that come back.

`conduit serve --capture` records real traffic the same way, and adds the raw Agent SDK
messages (or Codex notifications) under `upstream`.

Captures go to `~/.local/state/conduit/captures/<timestamp>/` by default.

## Providers and the web UI

A **provider** is one login of one type: a Claude Code, Codex or GitHub Copilot login. conduit can
hold as many as you like, in one priority order that is not scoped to a type: a Claude login, a
Copilot login and another Claude login can be ranked 1, 2 and 3 in that order. A new conversation
for a model more than one of them serves goes to the highest-ranked enabled login that is not
rate limited or logged out, whatever its type. If a login fails that way before answering,
conduit marks it (for the length of the limit, when the agent says) and retries on the next one
down the list. A conversation stays on the login it started on. Your existing Claude login is
always there as "Default login", and
Codex logins exist once you add them: pick type Codex, and enter `~/.codex` as the config
directory to reuse the login you already have. Codex needs no restart and no config; its models
appear in `/v1/models` as soon as a Codex login is added. Copilot works the same way: pick type
GitHub Copilot, and enter `~/.copilot` to reuse the login you already have. An OpenAI-compatible
server is added the same way with its base URL and API key instead of a config directory (see
[OpenAI-compatible servers](#openai-compatible-servers)). A login never stands in for one of
another type.

```bash
node src/cli.ts serve         # UI at http://127.0.0.1:4100/ui/
```

The UI lists each provider with its account, plan usage (5-hour and weekly windows, resets,
extra usage), and this session's request and token counts. You can reorder (across types, not
just within one), enable or disable, verify and remove providers, and add more. The Models page
shows which providers serve each model, hides models you don't want, and holds aliases. Adding
one takes a type, a name and a
config directory (default `~/.config/conduit/accounts/<name>`); conduit creates it and shows
the `CLAUDE_CONFIG_DIR=… claude /login`, `CODEX_HOME=… codex login` or
`COPILOT_HOME=… copilot login` command to run, then **Verify login** checks it.
Providers are stored in `~/.local/state/conduit/providers.json`.

With `server.api_key` set, the UI asks for it once and keeps a signed `HttpOnly` cookie.
Requests whose `Host` is not localhost or `server.host` (or `ui.allowed_hosts`) are refused.
`--no-ui` or `ui.enabled = false` turns the UI off. It defaults to dark; the toggle in the
header switches to light or system.

## Models and effort

- `/v1/models` lists what your logins offer, asked live from Claude Code, from Codex's
  `model/list`, from Copilot's model list and from each OpenAI-compatible server's `/models`. If one
  provider cannot answer, the others are still listed.
- A request goes to the provider that owns its model id: `claude-*` ids and the aliases
  `opus`, `sonnet`, `haiku` and `fable` to Claude; `gpt-*`, `o<N>` and `codex*` ids (and any id
  Codex listed) to Codex; `mock` to the mock model. Anything else goes to `default_provider`.
- A model several providers serve (Claude through Claude Code and through Copilot, GPT through
  Codex and through Copilot) is listed once and routed down a chain: see
  [Model routing and failover](#model-routing-and-failover).
- Any id Claude Code accepts works: full ids (`claude-opus-5-5`) or aliases. Codex models come
  from its own list (`gpt-5.6-terra`, ...), and Copilot's from its list (`gpt-6-sol`, ...).
- Effort comes from `reasoning_effort` on the request, a `:effort` suffix on the model
  (`claude-opus-5-5:high`, `gpt-5.6-terra:ultra`, handy when the harness only lets you set a model
  name), or `providers.<name>.effort`. An effort a Codex or Copilot model does not support is dropped.
- Thinking streams as `reasoning_content` by default. Set `reasoning = "think_tags"` or `"none"` to change that.

## Model routing and failover

Providers overlap: Claude Code and Copilot both serve Claude, Codex and Copilot both serve GPT.
conduit treats each model as one thing served by a chain of providers.

- **One model, many spellings.** Ids are compared case-insensitively with dots read as dashes and
  a trailing date stamp dropped, so Claude Code's `claude-sonnet-5-5` and Copilot's
  `claude-sonnet-5.5` are the same model. A request may use any spelling. `/v1/models` lists the
  model once, under the id its first provider gives it by default. For names that do not match,
  add an alias on the Models page.
- **A chain per model names the eligible provider types.** By default that is a model's own
  provider type (Claude Code for `claude-*`, Codex for `gpt-*`, `o<N>` and `codex*`) and then the
  rest: Copilot, then OpenAI-compatible servers. A model only one provider type lists has a chain
  of one.
- **Failover follows one global login order, across that chain.** Which of the eligible types'
  individual logins is tried, and in what order, is the one priority list set on the
  [Providers page](#providers-and-the-web-ui) - so a Claude login, a Copilot login and another
  Claude login can be tried in exactly that order, interleaved, rather than one whole type at a
  time. A request goes to the highest-ranked eligible login. If it answers with an error before
  anything has streamed (rate limited, logged out, no login, cannot start) the next login down the
  list takes over, whatever its type, with its own spelling of the model. If every login fails, the
  error names each. Once the response has started there is no going back.
- **Spent logins go last.** A login with no ready account (a plan window or extra-usage budget at
  100%, rate limited or logged out) is tried only after the others in the chain have failed.
- **Conversations stay put.** A conversation already running on one login, including one waiting
  for tool results, continues there whatever the priority order says.
- **Models page.** `/ui/models` shows every model with the provider types that serve it, in the
  order their chain tries them. It also holds the aliases and which models are hidden, saved in
  `~/.local/state/conduit/models.json` and applied to the next request. Which type goes first for
  a given model is this chain; which _login_ of an eligible type goes first is the Providers
  page's one global priority order; see [Providers and the web UI](#providers-and-the-web-ui).
- Ids nobody lists, such as the aliases `opus` or `sonnet`, go to the provider that claims them,
  else to `default_provider`. A request's effort default and the thinking format come from the
  first provider in the chain; an effort the provider that ends up serving does not support is dropped.

## How conversations map onto live sessions

Chat Completions is stateless, but a Claude Code, Codex or Copilot process is not. conduit keeps
one live process per conversation and recognizes each new request as a continuation of it. The
providers share this logic; only how the process is driven differs:

- **Tool round trip.** When the model calls a harness tool, conduit ends the HTTP response
  with `finish_reason: "tool_calls"` while the agent waits for the answer (Claude Code inside
  the MCP call, Codex inside its `item/tool/call` request, Copilot inside its tool handler). The
  next request carries the `tool` results. conduit matches them by `tool_call_id` (the agent's
  own id) and the model continues in the same process, with the prompt cache warm. Codex's and
  Copilot's calls can arrive a moment apart, so conduit waits `providers.codex.tool_settle_ms`
  or `providers.copilot.tool_settle_ms` for siblings before ending the response.
- **Follow-up turn.** When a request's history extends a session's, only the new user
  message is sent.
- **Anything else** (a restart, a model switch, edited history) starts a fresh process.
  The earlier history is resumed as real turns (for Claude: user text, assistant text,
  `tool_use` and `tool_result` blocks through the SDK's session store; for Codex: Responses
  items through `thread/inject_items`; for Copilot, whose SDK cannot load earlier turns: a
  transcript that leads the first prompt), so the conversation carries on and a restarted
  server picks up where it left off. Thinking is not replayed.

A session is identified by system prompt, tool set, model and effort. Sessions close
after `session_idle_seconds`, and a client that disconnects mid-turn closes its session.

## Codex

Codex is on as soon as you add a Codex login in the web UI. Until then it costs nothing and
starts no process. conduit runs `codex app-server` (JSON-RPC
over stdio, a Codex CLI you have installed) and drives one thread per conversation:

- The harness's tools are registered as Codex _dynamic tools_. Codex asks for each call and waits,
  exactly like the Claude MCP bridge, so the harness runs the tool and conduit hands the result back.
- Codex acts as a model. The process runs against a throwaway `CODEX_HOME` with only your
  `auth.json` linked in and a minimal generated `config.toml` that turns off its shell, browser,
  plugins, goals, memories and sub-agent features. Threads start with no environment, a read-only
  sandbox and approvals set to `never`, and any approval or user-input request is declined. Codex
  still advertises its code runner (`exec`, `wait`) and agent-collaboration tools to the model;
  with no environment they cannot reach your machine, and conduit logs a warning if one is used.
- `OPENAI_API_KEY` is removed from the environment so usage goes to your ChatGPT plan.
- Plan usage (5-hour, weekly or monthly windows) comes from `account/rateLimits/read`, and a
  `usageLimitExceeded` error marks that login rate limited until the window resets.
- Codex's `item/tool/call` and `dynamicTools` are still marked experimental by Codex. conduit was
  built against Codex CLI 0.160.

## GitHub Copilot as a provider

Copilot is on as soon as you add a GitHub Copilot login in the web UI. Until then it costs
nothing and starts no process. conduit drives the [Copilot SDK](https://www.npmjs.com/package/@github/copilot-sdk)
(a Copilot runtime over stdio) with one session per conversation, and serves every model your plan
lists, next to the same models from Claude Code and Codex:

- The harness's tools are registered as Copilot _custom tools_, overriding any built-in of the
  same name. Copilot awaits each handler while the HTTP client runs the tool, and conduit hands
  the result back.
- Copilot acts as a model. The runtime starts in the SDK's `empty` mode, the system prompt is
  replaced by the client's, only the client's tools are available (none of Copilot's shell, file
  or agent tools), custom instructions and config discovery are off, and every permission request
  is refused. `COPILOT_PROVIDER_*`, `COPILOT_MODEL` and `COPILOT_OFFLINE` are removed from its
  environment, so the BYOK setup from [Using it from GitHub Copilot](#using-it-from-github-copilot)
  cannot send it back to conduit.
- A login is a `COPILOT_HOME` (default `~/.copilot`). The runtime also honours `GH_TOKEN` from
  the environment, which is how conduit was tested.
- Plan usage comes from the account quota; only buckets with a limit (premium requests) get a
  meter. A `rate_limit` or `quota` error marks that login rate limited, and an authentication
  error marks it logged out; the next Copilot login takes over.
- A model with several context sizes is listed once per size, named for it (`Sonnet 5.5 (200K)`,
  `Sonnet 5.5 (1M)` with the id suffix `[1m]`). Only providers that can hold that size serve it,
  and Copilot is put on its long context tier for the larger one, which can cost more per token.
  Sizes within 10% of each other count as one.
- Each model's context window, output cap and reasoning efforts come straight from Copilot's
  model list, so `conduit setup copilot` needs no probing for them. Copilot's own `auto` router
  is not listed.
- Copilot's SDK has no way to load earlier turns into a session, so a cold start replays history
  as a transcript at the top of the first prompt instead of as real turns.
- Parts of the SDK's surface are marked experimental. conduit was built against
  `@github/copilot-sdk` 1.0.34.

## OpenAI-compatible servers

Any server that speaks the OpenAI Chat Completions API can be a provider: Ollama, LM Studio, vLLM,
llama.cpp's `llama-server`, OpenRouter, or a hosted API. Add one in the web UI (Providers, Add
provider, type OpenAI-compatible server) with a name, a base URL and an optional API key. Until you
add one it costs nothing.

- The base URL is the API root that `/models` and `/chat/completions` hang off, usually ending in
  `/v1` (`http://localhost:11434/v1` for Ollama, `http://localhost:1234/v1` for LM Studio,
  `https://openrouter.ai/api/v1`). The API key, if any, is sent as a bearer token and kept in
  `providers.json` (mode 0600). **Test connection** lists the server's models.
- Models come from the server's `/models`, with the context window and output cap read from
  whichever field the server reports (`context_length`, `max_model_len`, `top_provider`, ...).
  They are listed without any `vendor/` prefix and merge by the same normalized id as every other
  provider's, so OpenRouter's `anthropic/claude-sonnet-5.5` joins Claude Code's `claude-sonnet-5-5`
  in one chain, and a model two servers list is listed once. Requests may still use the server's
  full id, which is what conduit forwards. For names that do not match, add an alias on the Models page.
- Each turn is one request, forwarded as is: the harness's tools, `tool_choice`, sampling settings
  and history pass straight through, and the stream comes straight back, thinking included
  (`reasoning_content` or `reasoning`). There is no process and no session to keep warm. conduit
  always streams from the server and asks for usage, keeps only the standard message fields, and
  does not send thinking back.
- A model several servers list is tried on each in priority order. A `429` marks that server rate
  limited (for `retry-after` when the server says), a `401` or `403` marks it as failing
  authentication, and any error before something streamed moves on to the next server and then
  down the model's chain.
- An effort the server lists as unsupported is dropped. A server that refuses `reasoning_effort`
  with a `400` (Ollama, for a model that does not think) is asked again without it.
- These servers are billed however the server bills the key; none of the subscription
  containment above applies, because they are plain models with no tools of their own.

## Config

TOML, looked up at `--config`, then `$CONDUIT_CONFIG`, then `./conduit.toml`, then
`~/.config/conduit/config.toml`. See [conduit.example.toml](conduit.example.toml).
By default Claude runs isolated (`setting_sources = []`), so your CLAUDE.md, hooks,
plugins and MCP servers stay out of the model. `ANTHROPIC_API_KEY` is removed from Claude
Code's environment so usage goes to the subscription. `[providers.claude]` and
`[providers.codex]` and `[providers.copilot]` share the same keys for session limits, effort,
context window and reasoning output; Codex and Copilot add `tool_settle_ms`. `[providers.openai]`
has only `effort`, `context_window`, `reasoning` and `request_timeout_seconds`, since there is no
process. Logins and servers themselves are managed in the web UI.

## Development

```bash
pnpm test                          # unit + mock-server tests (no Claude, Codex or Copilot calls; Codex runs against a fake app-server, Copilot against a fake runtime)
pnpm typecheck
node scripts/e2e.ts http://127.0.0.1:4100/v1   # live tool round trip against a running server (uses your quota)
```

To add another agent (Grok, ...), follow [docs/adding-a-provider.md](docs/adding-a-provider.md).

Layout:

- `src/server.ts`: HTTP routing, auth, model routing
- `src/openai/`: Chat Completions wire types and SSE/JSON output
- `src/providers/`: what every conversation-backed provider shares: the turn lifecycle (`session.ts`), the session pool and failover (`conversationProvider.ts`), request matching and cold start (`matching.ts`, `conversation.ts`), pending tool calls (`pendingTools.ts`), failure classification (`failure.ts`) and usage types (`usage.ts`)
- `src/providers/claude/`: the Claude Code adapter: session (`session.ts`, `options.ts`), tool bridge (`toolBridge.ts`), history seed (`seed.ts`), model limits and usage
- `src/providers/codex/`: the Codex adapter: app-server client (`appServer.ts`), session, scratch home (`home.ts`), history seed, models and usage
- `src/providers/copilot/`: the Copilot adapter: SDK runtime wrapper (`runtime.ts`), session and its SDK translation (`session.ts`, `translate.ts`), history transcript (`seed.ts`), models and usage
- `src/routing/`: model routing: id normalization and default chains (`canonical.ts`), the persisted chains and aliases (`store.ts`), and the router that merges models across providers and fails over (`router.ts`)
- `src/providers/mock/`: the capture-mode model
- `src/capture/`: the JSON recorder
- `src/providers/`: also provider entries (`store.ts`) and priority routing and usage (`registry.ts`)
- `ui/`: the web UI (React Router, Tailwind, shadcn/ui, Conform + Zod), mounted by `src/ui.ts`

The Claude integration follows patterns from t3code's Claude adapter (`reference/t3code`):
how it drives the Agent SDK's `query()` with streaming input, isolates settings, and handles
the auth environment. It is not a copy of that adapter. t3code's adapter is built on Effect
and its own orchestration layer, which is more machinery than a stateless HTTP front needs.

## Terms

conduit drives your own Claude Code, Codex and GitHub Copilot installs for your own use.
Anthropic's, OpenAI's and GitHub's terms restrict offering subscription logins or limits through
third-party products, so don't expose a conduit instance to other people.

## Configure GitHub Copilot Desktop

`conduit setup copilot` registers conduit's models in Copilot Desktop's custom-model settings, including max prompt/output tokens, so sessions compact at the right size. The web UI's **Clients** page does the same with Preview and Apply buttons.

```sh
conduit setup copilot            # dry run: prints what would change
conduit setup copilot --write    # backs up ~/.copilot/data.db, then upserts a "Conduit" provider and its models
```

Setup probes each model with one tiny turn to read its real context window and output cap (`--no-probe` skips this and uses built-in defaults). Each model's supported reasoning efforts (`low`, `medium`, `high`, `xhigh`, `max`, as reported by Claude Code or Codex) are written too, as a JSON array in `supported_reasoning_efforts`; pass `--no-efforts` to leave that column alone. A model with no efforts keeps whatever you set in Copilot's form. Quit Copilot Desktop before `--write`, and restart it afterwards. Context windows and output limits come from, in order: limits the running server learned from real turns on your login, then a built-in table of values measured through Claude Code (`src/providers/claude/limits.ts`). Claude Code's limits can differ from the API docs and from plan to plan, for example Opus 4.6 and Sonnet 4.6 stay at 200K without a `[1m]` suffix, so running `setup copilot` while `conduit serve` is up (and has served a turn) gives the most accurate numbers. Restart `conduit serve` after upgrading so it picks up new defaults.
