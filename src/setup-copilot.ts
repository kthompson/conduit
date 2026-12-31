import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lookupModelsDev, primeModelsDevCatalog } from "./routing/modelsDev.ts";
import type { ModelRouter } from "./routing/router.ts";

export interface CopilotModel {
  id: string;
  displayName: string | undefined;
  contextWindow: number | undefined;
  maxPromptTokens?: number | undefined;
  maxOutputTokens: number | undefined;
  efforts: string[] | undefined;
  /** Whether the model takes image input; undefined when nothing knows, which leaves the registered flag alone. */
  supportsImageInput?: boolean | undefined;
}

export interface SetupOptions {
  dbPath?: string;
  baseUrl: string;
  providerName?: string;
  models: CopilotModel[];
  write: boolean;
  efforts: boolean;
}

/** The levels Copilot's SDK defines (`ReasoningEffort`). Anything else would be unknown to its model form. */
const COPILOT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function copilotEfforts(efforts: readonly string[] | undefined): string[] {
  return COPILOT_EFFORTS.filter((e) => efforts?.includes(e));
}

/**
 * The models to register, with the limits providers report. With `probe`, each
 * model first runs one tiny turn so the limits are the real ones.
 */
export async function copilotModels(
  router: ModelRouter,
  options: { probe: boolean; onProbe?: (provider: string, model: string, ok: boolean) => void },
): Promise<CopilotModel[]> {
  // The one-shot CLI has no server startup to prime the catalog, so wait for it here.
  await primeModelsDevCatalog();
  const list = async (): Promise<CopilotModel[]> =>
    (await router.listModels()).map((m) => ({
      id: m.id,
      displayName: m.displayName,
      contextWindow: m.contextWindow,
      maxPromptTokens: m.maxPromptTokens,
      maxOutputTokens: m.maxOutputTokens,
      efforts: m.supportedEfforts,
      supportsImageInput: m.supportsImageInput ?? lookupModelsDev(m.id)?.supportsImageInput,
    }));
  const models = await list();
  if (!options.probe) return models;
  for (const [name, p] of router.providerList()) {
    if (!p.probe) continue;
    for (const m of (await p.listModels()).filter((x) => p.owns(x.id))) {
      const ok = await p.probe(m.id).catch(() => false);
      options.onProbe?.(name, m.id, ok);
    }
  }
  router.refresh();
  const learned = new Map((await list()).map((m) => [m.id, m]));
  return models.map((m) =>
    Object.assign(m, {
      contextWindow: learned.get(m.id)?.contextWindow ?? m.contextWindow,
      maxPromptTokens: learned.get(m.id)?.maxPromptTokens ?? m.maxPromptTokens,
      maxOutputTokens: learned.get(m.id)?.maxOutputTokens ?? m.maxOutputTokens,
    }),
  );
}

export const defaultCopilotDb = path.join(homedir(), ".copilot", "data.db");

/** Max prompt tokens is what is left of the context window after reserving the output. */
export function promptBudget(
  m: Pick<CopilotModel, "contextWindow" | "maxPromptTokens" | "maxOutputTokens">,
): number | null {
  if (m.maxPromptTokens !== undefined) return m.maxPromptTokens;
  if (!m.contextWindow) return null;
  return Math.max(1, m.contextWindow - (m.maxOutputTokens ?? 0));
}

export interface CopilotCheck {
  /** `missing`: nothing registered yet. `outdated`: registered, but not what setup would write now. */
  state: "missing" | "outdated" | "ok";
  problems: string[];
}

/** Compares what Copilot Desktop has registered with what `setupCopilot` would write, without changing anything. */
export function checkCopilot(opts: {
  dbPath?: string;
  baseUrl: string;
  providerName?: string;
  models: CopilotModel[];
}): CopilotCheck {
  const dbPath = opts.dbPath ?? defaultCopilotDb;
  const name = opts.providerName ?? "Conduit";
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const provider = db
      .prepare("SELECT id, settings_json FROM model_providers WHERE type = 'custom' AND name = ?")
      .get(name) as { id: string; settings_json: string } | undefined;
    if (!provider) return { state: "missing", problems: [] };

    const problems: string[] = [];
    let settings: Record<string, unknown> = {};
    try {
      settings = JSON.parse(provider.settings_json) as Record<string, unknown>;
    } catch {
      problems.push("The provider's settings are unreadable.");
    }
    if (settings.baseUrl !== opts.baseUrl) {
      const current = typeof settings.baseUrl === "string" ? settings.baseUrl : "nothing";
      problems.push(`Points at ${current} instead of ${opts.baseUrl}.`);
    }
    if (settings.wireApi !== "completions") problems.push("Not using the chat completions API.");
    if (settings.authKind !== "none") problems.push("Sends credentials conduit does not need.");

    const rows = db
      .prepare(
        "SELECT model_id, max_prompt_tokens, max_output_tokens, supported_reasoning_efforts, supports_vision FROM provider_models WHERE provider_id = ?",
      )
      .all(provider.id) as Array<{
      model_id: string;
      max_prompt_tokens: number | null;
      max_output_tokens: number | null;
      supported_reasoning_efforts: string | null;
      supports_vision: number;
    }>;
    const registered = new Map(rows.map((r) => [r.model_id, r]));
    const missing: string[] = [];
    for (const m of opts.models) {
      const row = registered.get(m.id);
      if (!row) {
        missing.push(m.id);
        continue;
      }
      const prompt = promptBudget(m);
      if (prompt !== null && row.max_prompt_tokens !== prompt) {
        problems.push(
          `${m.id}: max prompt is ${row.max_prompt_tokens ?? "unset"}, expected ${prompt}.`,
        );
      }
      if (m.maxOutputTokens !== undefined && row.max_output_tokens !== m.maxOutputTokens) {
        problems.push(
          `${m.id}: max output is ${row.max_output_tokens ?? "unset"}, expected ${m.maxOutputTokens}.`,
        );
      }
      if (
        m.supportsImageInput !== undefined &&
        Boolean(row.supports_vision) !== m.supportsImageInput
      ) {
        problems.push(
          `${m.id}: image input is ${row.supports_vision ? "on" : "off"}, expected ${m.supportsImageInput ? "on" : "off"}.`,
        );
      }
      const expected = copilotEfforts(m.efforts);
      if (expected.length > 0) {
        let have: string[] = [];
        try {
          have = JSON.parse(row.supported_reasoning_efforts ?? "[]") as string[];
        } catch {
          // reported below as a mismatch
        }
        // Setup writes efforts in Copilot's order, so an exact match is the only good one.
        if (!Array.isArray(have) || have.join() !== expected.join()) {
          problems.push(`${m.id}: reasoning efforts differ from ${expected.join(", ")}.`);
        }
      }
    }
    if (missing.length > 0) problems.push(`Not registered yet: ${missing.join(", ")}.`);
    const served = new Set(opts.models.map((m) => m.id));
    const stale = rows.map((r) => r.model_id).filter((id) => !served.has(id));
    if (stale.length > 0) problems.push(`No longer served by conduit: ${stale.join(", ")}.`);
    return { state: problems.length > 0 ? "outdated" : "ok", problems };
  } finally {
    db.close();
  }
}

export function setupCopilot(opts: SetupOptions): string[] {
  const dbPath = opts.dbPath ?? defaultCopilotDb;
  if (!existsSync(dbPath)) {
    throw new Error(`Copilot Desktop database not found at ${dbPath}. Launch the app once first.`);
  }
  const name = opts.providerName ?? "Conduit";
  const lines: string[] = [];
  const db = new DatabaseSync(dbPath, { readOnly: !opts.write });
  try {
    const existing = db
      .prepare("SELECT id, settings_json FROM model_providers WHERE type = 'custom' AND name = ?")
      .get(name) as { id: string; settings_json: string } | undefined;
    const settings = JSON.stringify({
      baseUrl: opts.baseUrl,
      wireApi: "completions",
      authKind: "none",
      headersJson: "{}",
    });
    const providerId = existing?.id ?? randomUUID();
    lines.push(`${existing ? "update" : "create"} provider "${name}" -> ${opts.baseUrl}`);

    if (opts.write) {
      const backup = `${dbPath}.conduit-backup-${Date.now()}`;
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(dbPath, backup);
      lines.push(`backup: ${backup}`);
      db.exec("BEGIN IMMEDIATE");
      if (existing) {
        db.prepare("UPDATE model_providers SET settings_json = ?, updated_at = ? WHERE id = ?").run(
          settings,
          now(),
          providerId,
        );
      } else {
        db.prepare(
          "INSERT INTO model_providers (id, name, type, settings_json) VALUES (?, ?, 'custom', ?)",
        ).run(providerId, name, settings);
      }
    }
    for (const m of opts.models) {
      const prompt = promptBudget(m);
      const supported = opts.efforts ? copilotEfforts(m.efforts) : [];
      const efforts = supported.length > 0 ? JSON.stringify(supported) : null;
      lines.push(
        `model ${m.id}: prompt=${prompt ?? "-"} output=${m.maxOutputTokens ?? "-"} efforts=${efforts ?? "(unchanged)"} images=${m.supportsImageInput === undefined ? "(unchanged)" : m.supportsImageInput ? "yes" : "no"}`,
      );
      if (!opts.write) continue;
      db.prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, max_prompt_tokens, max_output_tokens, supported_reasoning_efforts, supports_vision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (provider_id, model_id) DO UPDATE SET
           max_prompt_tokens = excluded.max_prompt_tokens,
           max_output_tokens = excluded.max_output_tokens,
           supported_reasoning_efforts = COALESCE(excluded.supported_reasoning_efforts, supported_reasoning_efforts),
           supports_vision = CASE WHEN ? THEN excluded.supports_vision ELSE supports_vision END,
           updated_at = ?`,
      ).run(
        randomUUID(),
        providerId,
        m.id,
        m.displayName ?? m.id,
        prompt,
        m.maxOutputTokens ?? null,
        efforts,
        m.supportsImageInput ? 1 : 0,
        m.supportsImageInput === undefined ? 0 : 1,
        now(),
      );
    }
    if (opts.write) db.exec("COMMIT");
  } catch (error) {
    if (opts.write) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // no open transaction
      }
    }
    throw error;
  } finally {
    db.close();
  }
  lines.push(
    opts.write
      ? "written. Restart Copilot Desktop to pick up the changes."
      : "dry run; re-run with --write to apply.",
  );
  return lines;
}

function now(): string {
  return new Date().toISOString();
}
