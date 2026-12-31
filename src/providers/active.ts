import type { Config } from "../config.ts";
import { ClaudeProvider } from "./claude/provider.ts";
import { CodexProvider } from "./codex/provider.ts";
import { CopilotProvider } from "./copilot/provider.ts";
import { OpenAIProvider } from "./openai/provider.ts";
import { persistedRouter } from "../routing/router.ts";
import { ProviderRegistry } from "./registry.ts";
import { ProviderStore } from "./store.ts";

/** Every agent provider, sharing one registry of logins. */
export function agentProviders(config: Config, registry: ProviderRegistry) {
  return {
    claude: new ClaudeProvider(config.claude, registry),
    codex: new CodexProvider(config.codex, registry),
    copilot: new CopilotProvider(config.copilot, registry),
    openai: new OpenAIProvider(config.openai, registry),
  };
}

/** The providers and model router a one-shot command talks to. Codex, Copilot and OpenAI-compatible servers list models only once a login is added. */
export function activeProviders(config: Config) {
  const registry = new ProviderRegistry(new ProviderStore(), config);
  const providers = agentProviders(config, registry);
  return {
    providers: Object.values(providers),
    router: persistedRouter(providers, config.defaultProvider, registry),
  };
}
