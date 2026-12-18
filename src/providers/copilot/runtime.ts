import os from "node:os";
import path from "node:path";
import type {
  CopilotSession,
  GetAuthStatusResponse,
  ModelInfo,
  SessionConfig,
} from "@github/copilot-sdk";
import type { CopilotConfig } from "../../config.ts";

/** Env variables that point a Copilot runtime at another model endpoint, such as conduit itself. */
const REDIRECTING_ENV = /^(COPILOT_PROVIDER_|COPILOT_MODEL$|COPILOT_OFFLINE$)/;

export type CopilotAuthStatus = GetAuthStatusResponse;

/** One quota bucket as the Copilot account reports it. */
export interface CopilotQuotaSnapshot {
  isUnlimitedEntitlement: boolean;
  entitlementRequests: number;
  usedRequests: number;
  remainingPercentage: number;
  resetDate?: string | undefined;
}

export type CopilotSessionHandle = Pick<
  CopilotSession,
  "sessionId" | "on" | "send" | "abort" | "disconnect"
>;

/** The part of the Copilot SDK conduit uses, so tests can stand in for the real runtime. */
export interface CopilotRuntime {
  createSession(config: SessionConfig): Promise<CopilotSessionHandle>;
  deleteSession(id: string): Promise<void>;
  listModels(): Promise<ModelInfo[]>;
  authStatus(): Promise<CopilotAuthStatus>;
  quota(): Promise<Record<string, CopilotQuotaSnapshot | undefined>>;
  /** Rejects once the runtime process is gone. */
  ping(): Promise<void>;
}

export interface LaunchedCopilot {
  runtime: CopilotRuntime;
  dispose: () => Promise<void>;
}

/** Starts a Copilot runtime for one login. */
export type CopilotLauncher = (config: CopilotConfig) => Promise<LaunchedCopilot>;

/** Where Copilot keeps a login and its state for a given COPILOT_HOME setting. */
export function copilotHomeOf(config: Pick<CopilotConfig, "env">): string {
  return config.env.COPILOT_HOME ?? process.env.COPILOT_HOME ?? path.join(os.homedir(), ".copilot");
}

/**
 * The environment a Copilot runtime gets: the process environment and the
 * provider's own `env`, minus anything that would send its model requests
 * somewhere else. Copilot's BYOK variables are the usual way to point it at
 * conduit, so inheriting them would loop a request back into the server.
 */
export function copilotEnv(config: Pick<CopilotConfig, "env">): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...process.env, ...config.env };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined && !REDIRECTING_ENV.test(key)) env[key] = value;
  }
  return env;
}

/** Launches the real Copilot runtime through the SDK. The SDK loads on first use. */
export const launchCopilot: CopilotLauncher = async (config) => {
  const { CopilotClient, RuntimeConnection } = await import("@github/copilot-sdk");
  const client = new CopilotClient({
    // "empty" turns off the ambient features of a Copilot CLI: the model gets only what conduit grants.
    mode: "empty",
    baseDirectory: copilotHomeOf(config),
    workingDirectory: config.cwd,
    env: copilotEnv(config),
    ...(config.binary === undefined
      ? {}
      : { connection: RuntimeConnection.forStdio({ path: config.binary }) }),
  });
  await client.start();
  const runtime: CopilotRuntime = {
    createSession: (sessionConfig) => client.createSession(sessionConfig),
    deleteSession: (id) => client.deleteSession(id),
    listModels: () => client.listModels(),
    authStatus: () => client.getAuthStatus(),
    quota: async () => (await client.rpc.account.getQuota({})).quotaSnapshots,
    ping: async () => void (await client.getStatus()),
  };
  return {
    runtime,
    dispose: async () => {
      await client.stop().catch(() => {});
    },
  };
};

/** Runs `use` against a short-lived runtime and always shuts it down. */
export async function queryCopilot<T>(
  config: CopilotConfig,
  use: (runtime: CopilotRuntime) => Promise<T>,
  launch: CopilotLauncher = launchCopilot,
): Promise<T> {
  const { runtime, dispose } = await launch(config);
  try {
    return await use(runtime);
  } finally {
    await dispose();
  }
}
