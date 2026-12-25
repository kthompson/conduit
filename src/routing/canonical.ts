import type { ProviderName } from "../config.ts";

/**
 * A spelling-independent form of a model id, so the same model served by two
 * providers merges: Claude Code says `claude-sonnet-5-5` and
 * `claude-haiku-4-5-20251001` where Copilot says `claude-sonnet-5.5` and
 * `claude-haiku-4.5`. Case, dots versus dashes and a trailing date stamp
 * do not make a different model.
 */
export function canonicalId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replaceAll(".", "-")
    .replace(/-\d{8}$/, "");
}

/** The provider whose own subscription a model belongs to, judged from its id. */
export function nativeProvider(key: string): ProviderName | undefined {
  if (key.startsWith("claude-")) return "claude";
  if (/^(gpt-|o\d|codex)/.test(key)) return "codex";
  return undefined;
}

/** The order providers are tried in until a model has its own chain: its native provider, then the rest. */
const FALLBACK_ORDER: readonly ProviderName[] = ["claude", "codex", "copilot", "openai", "mock"];

export function defaultChain(key: string, serving: readonly ProviderName[]): ProviderName[] {
  const native = nativeProvider(key);
  const ordered = [native, ...FALLBACK_ORDER].filter((n): n is ProviderName => n !== undefined);
  return [...new Set(ordered)].filter((n) => serving.includes(n));
}
