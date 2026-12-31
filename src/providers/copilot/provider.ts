import type { CopilotConfig } from "../../config.ts";
import { log } from "../../log.ts";
import { ConversationProvider, type NewSessionArgs } from "../conversationProvider.ts";
import type { ProviderRegistry } from "../registry.ts";
import { canonicalId } from "../../routing/canonical.ts";
import type { ModelEntry, ProviderSettings } from "../types.ts";
import { fetchCopilotModels, type CopilotModelInfo } from "./models.ts";
import { launchCopilot, type CopilotLauncher } from "./runtime.ts";
import { CopilotSession } from "./session.ts";

const MODEL_CACHE_MS = 10 * 60 * 1000;
/** After a failed listing, wait this long before starting Copilot again just to ask. */
const FAILURE_CACHE_MS = 60 * 1000;

export class CopilotProvider extends ConversationProvider<CopilotSession> {
  readonly name = "copilot";
  protected readonly type = "copilot" as const;
  protected readonly agent: CopilotConfig;
  readonly settings: ProviderSettings;
  private readonly launch: CopilotLauncher;
  private models: { until: number; list: CopilotModelInfo[] } | undefined;

  /** With a registry, new conversations are routed across its logins by priority. */
  constructor(
    config: CopilotConfig,
    registry?: ProviderRegistry,
    launch: CopilotLauncher = launchCopilot,
  ) {
    super(registry);
    this.agent = config;
    this.launch = launch;
    this.settings = {
      effort: config.effort,
      reasoning: config.reasoning,
      contextWindow: config.contextWindow,
    };
  }

  /** Claims only what its login lists (judged from the last listing); the router sends a model to every provider that lists it. */
  owns(model: string): boolean {
    return this.models?.list.some((m) => canonicalId(m.id) === canonicalId(model)) ?? false;
  }

  async listModels(): Promise<ModelEntry[]> {
    const out: ModelEntry[] = [];
    for (const m of await this.supportedModels()) {
      const entry: ModelEntry = {
        id: m.id,
        ownedBy: "github-copilot",
        displayName: m.name,
        supportedEfforts: m.supportedEfforts,
        contextWindow: m.maxPromptTokens ?? m.contextWindow,
      };
      if (m.maxPromptTokens !== undefined) entry.maxPromptTokens = m.maxPromptTokens;
      if (m.longContextPromptTokens !== undefined) {
        entry.longContextWindow = m.longContextPromptTokens;
      }
      if (m.maxOutputTokens !== undefined) entry.maxOutputTokens = m.maxOutputTokens;
      if (m.supportsImageInput !== undefined) entry.supportsImageInput = m.supportsImageInput;
      out.push(entry);
    }
    return out;
  }

  /** Copilot lists each model's real limits up front, so there is nothing to learn from a turn. */
  async probe(model: string): Promise<boolean> {
    return (await this.supportedModels()).some((m) => m.id === model);
  }

  protected createSession(args: NewSessionArgs<CopilotSession>): CopilotSession {
    const config =
      args.entry && this.registry ? this.registry.copilotConfig(args.entry) : this.agent;
    return new CopilotSession(
      {
        key: args.key,
        providerId: args.providerId,
        model: args.model,
        effort: this.usableEffort(args.model, args.effort),
        system: args.system,
        tools: args.tools,
        history: args.history,
        longContext: args.longContext,
        config,
        launch: this.launch,
      },
      args.onClose,
    );
  }

  /** Drops an effort the model is known not to support, rather than failing the request. */
  private usableEffort(model: string, effort: string | undefined): string | undefined {
    if (effort === undefined) return undefined;
    const info = this.models?.list.find((m) => m.id === model);
    if (!info) return effort;
    if (info.supportedEfforts.includes(effort)) return effort;
    log.warn("ignoring effort the model does not support", { model, effort });
    return undefined;
  }

  /** Models come from the highest-priority enabled login. */
  private modelsConfig(): CopilotConfig {
    const first = this.registry?.store.enabled("copilot")[0];
    return first && this.registry ? this.registry.copilotConfig(first) : this.agent;
  }

  private async supportedModels(): Promise<CopilotModelInfo[]> {
    // No Copilot login yet means no Copilot runtime: there is nothing to ask and nothing to start.
    if (this.registry && this.registry.store.enabled("copilot").length === 0) return [];
    const cached = this.models;
    if (cached && Date.now() < cached.until) return cached.list;
    try {
      const list = await fetchCopilotModels(this.modelsConfig(), this.launch);
      this.models = { until: Date.now() + MODEL_CACHE_MS, list };
      return list;
    } catch (error) {
      log.warn("could not list Copilot models", { error: String(error) });
      this.models = { until: Date.now() + FAILURE_CACHE_MS, list: cached?.list ?? [] };
      return this.models.list;
    }
  }
}
