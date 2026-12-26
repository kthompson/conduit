import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse } from "smol-toml";

export type ProviderName = "claude" | "codex" | "copilot" | "openai" | "mock";
export type ReasoningOutput = "reasoning_content" | "think_tags" | "none";

export interface ServerConfig {
  host: string;
  port: number;
  /** When set, clients must send `Authorization: Bearer <api_key>` (or `x-api-key`). */
  apiKey: string | undefined;
}

export interface CaptureConfig {
  enabled: boolean;
  dir: string;
}

/** Settings shared by every provider that keeps a live agent process per conversation. */
export interface AgentConfig {
  /** Path to the provider's CLI binary. Unset uses the one on PATH (Claude: the SDK's bundled one). */
  binary: string | undefined;
  /** Working directory for the agent process. */
  cwd: string;
  /** Seconds a live session may sit unused before its process is closed. */
  sessionIdleSeconds: number;
  /** Maximum live sessions (agent processes) kept at once. */
  maxSessions: number;
  /** Seconds the model waits for the client to return a tool result. */
  toolTimeoutSeconds: number;
  /** Default effort when the request does not carry `reasoning_effort`. */
  effort: string | undefined;
  /** Context window (tokens) advertised in /v1/models until a live turn reports the real one. */
  contextWindow: number | undefined;
  /** How the model's thinking is surfaced in chat completion output. */
  reasoning: ReasoningOutput;
  /** Extra environment variables for the agent process. */
  env: Record<string, string>;
}

export interface ClaudeConfig extends AgentConfig {
  /** Claude Code settings layers to load. Empty keeps the model isolated from user/project config. */
  settingSources: Array<"user" | "project" | "local">;
  /** Drop ANTHROPIC_API_KEY from the child env so Claude Code uses the subscription login. */
  stripApiKey: boolean;
}

export interface CodexConfig extends AgentConfig {
  /** Drop OPENAI_API_KEY from the child env so Codex uses the ChatGPT login. */
  stripApiKey: boolean;
  /** Milliseconds to wait for more parallel tool calls before handing the batch to the client. */
  toolSettleMs: number;
}

export interface CopilotConfig extends AgentConfig {
  /** Milliseconds to wait for more parallel tool calls before handing the batch to the client. */
  toolSettleMs: number;
}

/**
 * Settings for OpenAI-compatible servers (Ollama, LM Studio, vLLM, OpenRouter, ...). Each server is a
 * login added in the web UI with its base URL and API key; these are the defaults they share.
 */
export interface OpenAIConfig {
  /** Default effort when the request does not carry `reasoning_effort`. Unset sends none. */
  effort: string | undefined;
  /** Context window (tokens) advertised for models whose server does not report one. */
  contextWindow: number | undefined;
  /** How the model's thinking is surfaced in chat completion output. */
  reasoning: ReasoningOutput;
  /** Seconds to wait for the server to start answering a request. */
  requestTimeoutSeconds: number;
}

export interface UiConfig {
  /** Serve the web UI at /ui. */
  enabled: boolean;
  /** Extra Host header names the UI answers to; localhost and server.host are always allowed. "*" allows any. */
  allowedHosts: string[];
  /** Send the Content-Security-Policy as report-only. */
  cspReportOnly: boolean;
}

export interface Config {
  server: ServerConfig;
  ui: UiConfig;
  capture: CaptureConfig;
  defaultProvider: ProviderName;
  claude: ClaudeConfig;
  codex: CodexConfig;
  copilot: CopilotConfig;
  openai: OpenAIConfig;
  /** File the config was read from, if any. */
  source: string | undefined;
}

export const stateDir = path.join(
  process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"),
  "conduit",
);

export const userConfigPath = path.join(
  process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"),
  "conduit",
  "config.toml",
);

export function defaultConfig(): Config {
  return {
    server: { host: "127.0.0.1", port: 4100, apiKey: undefined },
    ui: { enabled: true, allowedHosts: [], cspReportOnly: false },
    capture: { enabled: false, dir: path.join(stateDir, "captures") },
    defaultProvider: "claude",
    claude: {
      binary: undefined,
      cwd: process.cwd(),
      settingSources: [],
      stripApiKey: true,
      sessionIdleSeconds: 900,
      maxSessions: 8,
      toolTimeoutSeconds: 3600,
      effort: undefined,
      contextWindow: 200_000,
      reasoning: "reasoning_content",
      env: {},
    },
    codex: {
      binary: undefined,
      cwd: process.cwd(),
      stripApiKey: true,
      sessionIdleSeconds: 900,
      maxSessions: 8,
      toolTimeoutSeconds: 3600,
      effort: undefined,
      contextWindow: 272_000,
      reasoning: "reasoning_content",
      toolSettleMs: 150,
      env: {},
    },
    copilot: {
      binary: undefined,
      cwd: process.cwd(),
      sessionIdleSeconds: 900,
      maxSessions: 8,
      toolTimeoutSeconds: 3600,
      effort: undefined,
      contextWindow: 200_000,
      reasoning: "reasoning_content",
      toolSettleMs: 150,
      env: {},
    },
    openai: {
      effort: undefined,
      contextWindow: undefined,
      reasoning: "reasoning_content",
      requestTimeoutSeconds: 300,
    },
    source: undefined,
  };
}

/** Resolution order: explicit path, $CONDUIT_CONFIG, ./conduit.toml, ~/.config/conduit/config.toml. */
export function findConfigFile(explicit?: string): string | undefined {
  if (explicit) return explicit;
  const candidates = [
    process.env.CONDUIT_CONFIG,
    path.resolve("conduit.toml"),
    userConfigPath,
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  return candidates.find((p) => existsSync(p));
}

export function loadConfig(explicit?: string): Config {
  const config = defaultConfig();
  const file = findConfigFile(explicit);
  if (file === undefined) return config;
  const raw = parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  applyToml(config, raw, file);
  config.source = file;
  return config;
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(homedir(), p.slice(1)) : p;
}

function applyToml(config: Config, raw: Record<string, unknown>, file: string): void {
  const where = (key: string) => `${file}: ${key}`;
  const server = table(raw.server, where("server"));
  if (server) {
    config.server.host = str(server.host, where("server.host")) ?? config.server.host;
    config.server.port = num(server.port, where("server.port")) ?? config.server.port;
    config.server.apiKey = nonEmpty(str(server.api_key, where("server.api_key")));
  }

  const ui = table(raw.ui, where("ui"));
  if (ui) {
    config.ui.enabled = bool(ui.enabled, where("ui.enabled")) ?? config.ui.enabled;
    if (ui.allowed_hosts !== undefined) {
      config.ui.allowedHosts = strList(ui.allowed_hosts, where("ui.allowed_hosts"));
    }
    config.ui.cspReportOnly =
      bool(ui.csp_report_only, where("ui.csp_report_only")) ?? config.ui.cspReportOnly;
  }

  const capture = table(raw.capture, where("capture"));
  if (capture) {
    config.capture.enabled = bool(capture.enabled, where("capture.enabled")) ?? false;
    const dir = str(capture.dir, where("capture.dir"));
    if (dir) config.capture.dir = path.resolve(expandHome(dir));
  }

  const provider = str(raw.default_provider, where("default_provider"));
  if (provider) config.defaultProvider = providerName(provider, where("default_provider"));

  const providers = table(raw.providers, where("providers"));
  const claude = table(providers?.claude, where("providers.claude"));
  if (claude) {
    const c = config.claude;
    applyAgentToml(c, claude, "providers.claude", where);
    if (claude.setting_sources !== undefined) {
      const sources = strList(claude.setting_sources, where("providers.claude.setting_sources"));
      for (const s of sources) {
        if (s !== "user" && s !== "project" && s !== "local") {
          throw new Error(`${where("providers.claude.setting_sources")}: unknown source "${s}"`);
        }
      }
      c.settingSources = sources as ClaudeConfig["settingSources"];
    }
    c.stripApiKey =
      bool(claude.strip_api_key, where("providers.claude.strip_api_key")) ?? c.stripApiKey;
  }

  const codex = table(providers?.codex, where("providers.codex"));
  if (codex) {
    const c = config.codex;
    applyAgentToml(c, codex, "providers.codex", where);
    c.stripApiKey =
      bool(codex.strip_api_key, where("providers.codex.strip_api_key")) ?? c.stripApiKey;
    c.toolSettleMs =
      num(codex.tool_settle_ms, where("providers.codex.tool_settle_ms")) ?? c.toolSettleMs;
  }

  const copilot = table(providers?.copilot, where("providers.copilot"));
  if (copilot) {
    const c = config.copilot;
    applyAgentToml(c, copilot, "providers.copilot", where);
    c.toolSettleMs =
      num(copilot.tool_settle_ms, where("providers.copilot.tool_settle_ms")) ?? c.toolSettleMs;
  }

  const openai = table(providers?.openai, where("providers.openai"));
  if (openai) {
    const c = config.openai;
    const key = (name: string) => where(`providers.openai.${name}`);
    c.effort = nonEmpty(str(openai.effort, key("effort")));
    c.contextWindow = num(openai.context_window, key("context_window")) ?? c.contextWindow;
    const reasoning = str(openai.reasoning, key("reasoning"));
    if (reasoning !== undefined) c.reasoning = reasoningOutput(reasoning, key("reasoning"));
    c.requestTimeoutSeconds =
      num(openai.request_timeout_seconds, key("request_timeout_seconds")) ??
      c.requestTimeoutSeconds;
  }
}

/** The keys every agent provider table shares. */
function applyAgentToml(
  c: AgentConfig,
  raw: Record<string, unknown>,
  prefix: string,
  where: (key: string) => string,
): void {
  const key = (name: string) => where(`${prefix}.${name}`);
  const binary = nonEmpty(str(raw.binary, key("binary")));
  c.binary = binary === undefined ? undefined : expandHome(binary);
  const cwd = nonEmpty(str(raw.cwd, key("cwd")));
  if (cwd) c.cwd = path.resolve(expandHome(cwd));
  c.sessionIdleSeconds =
    num(raw.session_idle_seconds, key("session_idle_seconds")) ?? c.sessionIdleSeconds;
  c.maxSessions = num(raw.max_sessions, key("max_sessions")) ?? c.maxSessions;
  c.toolTimeoutSeconds =
    num(raw.tool_timeout_seconds, key("tool_timeout_seconds")) ?? c.toolTimeoutSeconds;
  c.effort = nonEmpty(str(raw.effort, key("effort")));
  c.contextWindow = num(raw.context_window, key("context_window")) ?? c.contextWindow;
  const reasoning = str(raw.reasoning, key("reasoning"));
  if (reasoning !== undefined) c.reasoning = reasoningOutput(reasoning, key("reasoning"));
  const env = table(raw.env, key("env"));
  if (env) {
    for (const [k, v] of Object.entries(env)) c.env[k] = String(v);
  }
}

function reasoningOutput(value: string, where: string): ReasoningOutput {
  if (value === "reasoning_content" || value === "think_tags" || value === "none") return value;
  throw new Error(`${where}: expected reasoning_content, think_tags or none`);
}

function providerName(value: string, where: string): ProviderName {
  if (
    value === "claude" ||
    value === "codex" ||
    value === "copilot" ||
    value === "openai" ||
    value === "mock"
  ) {
    return value;
  }
  throw new Error(
    `${where}: unknown provider "${value}" (expected claude, codex, copilot, openai or mock)`,
  );
}

function table(value: unknown, where: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where}: expected a table`);
  }
  return value as Record<string, unknown>;
}

function str(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${where}: expected a string`);
  return value;
}

function num(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${where}: expected a number`);
  }
  return value;
}

function bool(value: unknown, where: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${where}: expected true or false`);
  return value;
}

function strList(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`${where}: expected an array of strings`);
  }
  return value as string[];
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value.trim();
}
