import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { stateDir, type ProviderName } from "../config.ts";
import { canonicalId } from "./canonical.ts";

export const defaultRoutesPath = path.join(stateDir, "models.json");

const names = z.enum([
  "claude",
  "codex",
  "copilot",
  "openai",
  "mock",
]) satisfies z.ZodType<ProviderName>;

const fileSchema = z.object({
  version: z.literal(1),
  /** Per model: the provider types to try, in order. A model with no entry uses the default chain. */
  chains: z.record(z.string(), z.array(names).min(1)).default({}),
  /** Another spelling for a model: alias to the model it means. Both are canonical ids. */
  aliases: z.record(z.string(), z.string()).default({}),
  /** Models hidden from clients and unavailable for direct routing. */
  ignored: z.array(z.string()).default([]),
});

export class RouteConflictError extends Error {}

/**
 * Routing overrides beyond the defaults: custom provider chains, aliases and
 * ignored models. Persisted as JSON; with no file they live in memory only.
 */
export class RouteStore {
  private readonly file: string | undefined;
  private chains: Record<string, ProviderName[]> = {};
  private aliasMap: Record<string, string> = {};
  private ignoredKeys = new Set<string>();

  constructor(file?: string) {
    this.file = file;
    if (file !== undefined && existsSync(file)) {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
      this.chains = parsed.data.chains;
      this.aliasMap = parsed.data.aliases;
      this.ignoredKeys = new Set(parsed.data.ignored);
    }
  }

  /** The canonical id a request's model means, following one alias. */
  resolve(model: string): string {
    const key = canonicalId(model);
    return this.aliasMap[key] ?? key;
  }

  /** The custom chain for a model, if one was set. */
  chain(key: string): ProviderName[] | undefined {
    return this.chains[key];
  }

  setChain(key: string, chain: ProviderName[]): void {
    if (chain.length === 0) throw new RouteConflictError("A model needs at least one provider");
    this.chains[key] = [...new Set(chain)];
    this.save();
  }

  /** Back to the default chain. */
  clearChain(key: string): void {
    delete this.chains[key];
    this.save();
  }

  isIgnored(key: string): boolean {
    return this.ignoredKeys.has(key);
  }

  ignored(): string[] {
    return [...this.ignoredKeys];
  }

  setIgnored(key: string, ignored: boolean): void {
    if (ignored) this.ignoredKeys.add(key);
    else this.ignoredKeys.delete(key);
    this.save();
  }

  aliases(): Record<string, string> {
    return { ...this.aliasMap };
  }

  addAlias(alias: string, target: string): void {
    const from = canonicalId(alias);
    const to = canonicalId(target);
    if (from.length === 0 || to.length === 0) throw new RouteConflictError("Name both models");
    if (from === to) throw new RouteConflictError("That is already the same model");
    if (to in this.aliasMap) {
      throw new RouteConflictError(`${target} is itself an alias; point at the model it means`);
    }
    if (Object.values(this.aliasMap).includes(from)) {
      throw new RouteConflictError(`Another alias already points at ${alias}`);
    }
    this.aliasMap[from] = to;
    this.save();
  }

  removeAlias(alias: string): void {
    delete this.aliasMap[canonicalId(alias)];
    this.save();
  }

  private save(): void {
    if (this.file === undefined) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify(
        { version: 1, chains: this.chains, aliases: this.aliasMap, ignored: this.ignored() },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    renameSync(tmp, this.file);
  }
}
