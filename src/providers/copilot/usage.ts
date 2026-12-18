import type { CopilotConfig } from "../../config.ts";
import {
  failedUsage,
  type ProviderAccount,
  type ProviderUsage,
  type UsageWindow,
} from "../usage.ts";
import {
  queryCopilot,
  type CopilotAuthStatus,
  type CopilotLauncher,
  type CopilotQuotaSnapshot,
} from "./runtime.ts";

const QUOTA_LABELS: Record<string, string> = {
  premium_interactions: "Premium requests",
  chat: "Chat",
  completions: "Completions",
};

/** One meter per quota bucket that has a limit; unlimited buckets have nothing to show. */
export function windowsOf(quota: Record<string, CopilotQuotaSnapshot | undefined>): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const [key, snapshot] of Object.entries(quota)) {
    if (!snapshot || snapshot.isUnlimitedEntitlement || snapshot.entitlementRequests <= 0) continue;
    out.push({
      id: key,
      label: QUOTA_LABELS[key] ?? key,
      percent: Math.min(100, Math.max(0, 100 - snapshot.remainingPercentage)),
      resetsAt: snapshot.resetDate ? new Date(snapshot.resetDate).toISOString() : null,
    });
  }
  return out;
}

function accountOf(status: CopilotAuthStatus): ProviderAccount {
  return {
    // Copilot reports a GitHub login, not an email address.
    email: status.login,
    organization: undefined,
    plan: undefined,
    auth: status.statusMessage ?? `GitHub login (${status.authType ?? "unknown source"})`,
    billedToApi: false,
  };
}

/** Asks a short-lived Copilot runtime who is logged in and how much of the plan's quota is used. */
export async function fetchCopilotUsage(
  config: CopilotConfig,
  launch?: CopilotLauncher,
): Promise<ProviderUsage> {
  try {
    return await queryCopilot(
      config,
      async (runtime) => {
        const status = await runtime.authStatus();
        if (!status.isAuthenticated) {
          return failedUsage(
            status.statusMessage ?? "GitHub Copilot is not logged in. Run `copilot login`.",
          );
        }
        const result: ProviderUsage = {
          fetchedAt: Date.now(),
          account: accountOf(status),
          windows: [],
          extraUsage: undefined,
          error: undefined,
        };
        try {
          result.windows = windowsOf(await runtime.quota());
        } catch (error) {
          // Plan limits are a nice-to-have, so a failure only drops the meters.
          result.error = `Plan limits unavailable: ${error instanceof Error ? error.message : String(error)}`;
        }
        return result;
      },
      launch,
    );
  } catch (error) {
    return failedUsage(error);
  }
}
