import type { OpenAIEntry } from "../store.ts";
import { failedUsage, type ProviderUsage } from "../usage.ts";
import { fetchModels } from "./client.ts";

/**
 * An OpenAI-compatible server has no account or plan to report, so "logged in" means it answers
 * `/models` with this key. Billing, if any, is whatever the server charges the key.
 */
export async function fetchOpenAIUsage(entry: OpenAIEntry): Promise<ProviderUsage> {
  try {
    const models = await fetchModels({ baseUrl: entry.baseUrl, apiKey: entry.apiKey });
    return {
      fetchedAt: Date.now(),
      account: {
        email: undefined,
        organization: new URL(entry.baseUrl).host,
        plan: `${models.length} ${models.length === 1 ? "model" : "models"}`,
        auth: entry.apiKey === undefined ? "no API key" : "API key",
        billedToApi: true,
      },
      windows: [],
      extraUsage: undefined,
      error: undefined,
    };
  } catch (error) {
    return failedUsage(error);
  }
}
