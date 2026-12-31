import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { expandHome, stateDir, userConfigPath } from "../config.ts";
import { log } from "../log.ts";

/** The implicit Claude login: whatever Claude Code uses by default. Always present. */
export const DEFAULT_PROVIDER_ID = "default";

const base = {
  id: z.string().min(1),
  name: z.string().trim().min(1, "Name is required").max(64, "Keep the name under 64 characters"),
  enabled: z.boolean().default(true),
};

/** A Claude Code login. `configDir` unset means "whatever Claude Code uses by default". */
const claudeEntry = z.object({
  ...base,
  type: z.literal("claude"),
  configDir: z.string().min(1).optional(),
});

/** A Codex login. `configDir` is its CODEX_HOME; unset means "whatever Codex uses by default". */
const codexEntry = z.object({
  ...base,
  type: z.literal("codex"),
  configDir: z.string().min(1).optional(),
});

/** A GitHub Copilot login. `configDir` is its COPILOT_HOME; unset means "whatever Copilot uses by default". */
const copilotEntry = z.object({
  ...base,
  type: z.literal("copilot"),
  configDir: z.string().min(1).optional(),
});

/**
 * An OpenAI-compatible server (Ollama, LM Studio, vLLM, OpenRouter, ...). There is nothing on disk to
 * log in with: `baseUrl` is the API root that `/models` and `/chat/completions` hang off.
 */
const openaiEntry = z.object({
  ...base,
  type: z.literal("openai"),
  baseUrl: z.url({ protocol: /^https?$/, error: "Enter an http(s) URL" }),
  apiKey: z.string().min(1).optional(),
  /** Never set; present so every entry can be asked for its login directory. */
  configDir: z.undefined().optional(),
});

/** Add further provider types (grok, ...) to this union. */
export const providerEntrySchema = z.discriminatedUnion("type", [
  claudeEntry,
  codexEntry,
  copilotEntry,
  openaiEntry,
]);
export type ProviderEntry = z.infer<typeof providerEntrySchema>;
export type ProviderType = ProviderEntry["type"];
export type OpenAIEntry = Extract<ProviderEntry, { type: "openai" }>;
export const providerTypes: ProviderType[] = ["claude", "codex", "copilot", "openai"];

/** `https://host/v1/` and `https://host/v1` are the same server. */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

const fileSchema = z.object({
  version: z.literal(1),
  /** Priority order: earlier entries are tried first. */
  providers: z.array(z.unknown()),
});

/** A new or renamed provider clashes with an existing one. */
export class ProviderConflictError extends Error {
  readonly field: "name" | "configDir" | "baseUrl";

  constructor(field: "name" | "configDir" | "baseUrl", message: string) {
    super(message);
    this.field = field;
  }
}

export interface NewProvider {
  type: ProviderType;
  name: string;
  /** Directory holding this login (CLAUDE_CONFIG_DIR, CODEX_HOME or COPILOT_HOME). Defaults to <config>/conduit/accounts/<slug>. */
  configDir?: string | undefined;
  /** An OpenAI-compatible server's API root, such as http://localhost:11434/v1. Required for `openai`. */
  baseUrl?: string | undefined;
  /** Sent as a bearer token to an OpenAI-compatible server. */
  apiKey?: string | undefined;
}

export const defaultStorePath = path.join(stateDir, "providers.json");
export const accountsDir = path.join(path.dirname(userConfigPath), "accounts");

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "provider";
}

export function defaultConfigDir(name: string): string {
  return path.join(accountsDir, slugify(name));
}

/**
 * The providers the user has configured, in one global priority order, persisted
 * as JSON. Priority is not scoped to a provider type: a Claude login, a Copilot
 * login and another Claude login can be ranked 1, 2 and 3 in that order, so a
 * model several of them serve tries whichever is highest, whatever its type. The
 * implicit "default" Claude login is always present and cannot be removed; Codex
 * and Copilot logins exist only once added.
 */
export class ProviderStore {
  private readonly file: string;
  private entries: ProviderEntry[];
  /** Entries of provider types this build doesn't know; kept verbatim so saving doesn't drop them. */
  private foreign: unknown[] = [];

  constructor(file: string = defaultStorePath) {
    this.file = file;
    this.entries = this.load();
  }

  list(): ProviderEntry[] {
    return [...this.entries];
  }

  get(id: string): ProviderEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  /** Enabled providers in priority order, optionally only those of one type. */
  enabled(type?: ProviderType): ProviderEntry[] {
    return this.entries.filter((e) => e.enabled && (type === undefined || e.type === type));
  }

  add(input: NewProvider): ProviderEntry {
    const name = input.name.trim();
    if (this.entries.some((e) => e.name.toLowerCase() === name.toLowerCase())) {
      throw new ProviderConflictError("name", `A provider named "${name}" already exists`);
    }
    const id = this.uniqueId(name);
    if (input.type === "openai") return this.addServer(id, name, input);
    const given = input.configDir?.trim();
    const configDir = path.resolve(
      expandHome(given !== undefined && given.length > 0 ? given : defaultConfigDir(name)),
    );
    if (this.entries.some((e) => e.type === input.type && e.configDir === configDir)) {
      throw new ProviderConflictError("configDir", `Another provider already uses ${configDir}`);
    }
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const entry = providerEntrySchema.parse({
      id,
      type: input.type,
      name,
      enabled: true,
      configDir,
    });
    this.entries.push(entry);
    this.save();
    return entry;
  }

  private addServer(id: string, name: string, input: NewProvider): ProviderEntry {
    const baseUrl = normalizeBaseUrl(input.baseUrl ?? "");
    const key = input.apiKey?.trim();
    const apiKey = key === "" ? undefined : key;
    if (
      this.entries.some((e) => e.type === "openai" && e.baseUrl === baseUrl && e.apiKey === apiKey)
    ) {
      throw new ProviderConflictError(
        "baseUrl",
        `Another provider already uses ${baseUrl} with the same key`,
      );
    }
    const parsed = providerEntrySchema.safeParse({
      id,
      type: "openai",
      name,
      enabled: true,
      baseUrl,
      ...(apiKey === undefined ? {} : { apiKey }),
    });
    if (!parsed.success) {
      throw new ProviderConflictError("baseUrl", parsed.error.issues[0]?.message ?? "Invalid URL");
    }
    this.entries.push(parsed.data);
    this.save();
    return parsed.data;
  }

  update(id: string, patch: { name?: string; enabled?: boolean }): ProviderEntry {
    const index = this.indexOf(id);
    const current = this.entries[index] as ProviderEntry;
    const name = patch.name?.trim() ?? current.name;
    if (this.entries.some((e) => e.id !== id && e.name.toLowerCase() === name.toLowerCase())) {
      throw new ProviderConflictError("name", `A provider named "${name}" already exists`);
    }
    const next = providerEntrySchema.parse({
      ...current,
      name,
      enabled: patch.enabled ?? current.enabled,
    });
    this.entries[index] = next;
    this.save();
    return next;
  }

  /**
   * Moves a provider one step toward the front (up, higher priority) or the back
   * (down), past its immediate neighbour whatever that neighbour's type: this is
   * one global order, so a provider can move past, and interleave with, logins of
   * other types.
   */
  move(id: string, direction: "up" | "down"): void {
    const index = this.indexOf(id);
    const target = index + (direction === "up" ? -1 : 1);
    if (target < 0 || target >= this.entries.length) return;
    const moved = this.entries[index] as ProviderEntry;
    this.entries[index] = this.entries[target] as ProviderEntry;
    this.entries[target] = moved;
    this.save();
  }

  /** Removes the entry only; the login directory on disk is left alone. */
  remove(id: string): ProviderEntry {
    if (id === DEFAULT_PROVIDER_ID) throw new Error("The default provider cannot be removed");
    const index = this.indexOf(id);
    const [removed] = this.entries.splice(index, 1);
    this.save();
    return removed as ProviderEntry;
  }

  private indexOf(id: string): number {
    const index = this.entries.findIndex((e) => e.id === id);
    if (index === -1) throw new Error(`No provider with id "${id}"`);
    return index;
  }

  private uniqueId(name: string): string {
    const slug = slugify(name);
    let id = slug;
    for (let n = 2; this.entries.some((e) => e.id === id) || id === DEFAULT_PROVIDER_ID; n++) {
      id = `${slug}-${n}`;
    }
    return id;
  }

  private load(): ProviderEntry[] {
    const entries: ProviderEntry[] = [];
    if (existsSync(this.file)) {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (!parsed.success) {
        throw new Error(`${this.file}: ${z.prettifyError(parsed.error)}`);
      }
      for (const [index, raw] of parsed.data.providers.entries()) {
        const entry = providerEntrySchema.safeParse(raw);
        if (entry.success) {
          entries.push(entry.data);
          continue;
        }
        const type = (raw as { type?: unknown } | null)?.type;
        if (typeof type === "string" && !(providerTypes as string[]).includes(type)) {
          log.warn("ignoring provider of unknown type", { file: this.file, index, type });
          this.foreign.push(raw);
          continue;
        }
        throw new Error(
          `${this.file}: ${z.prettifyError(entry.error)}\n  → at providers[${String(index)}]`,
        );
      }
    }
    if (!entries.some((e) => e.id === DEFAULT_PROVIDER_ID)) {
      entries.unshift({
        id: DEFAULT_PROVIDER_ID,
        type: "claude",
        name: "Default login",
        enabled: true,
      });
    }
    return entries;
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ version: 1, providers: [...this.entries, ...this.foreign] }, null, 2) + "\n",
      {
        mode: 0o600,
      },
    );
    renameSync(tmp, this.file);
  }
}
