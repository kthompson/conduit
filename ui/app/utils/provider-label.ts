import { PRODUCT } from "#app/components/brand-icon.tsx";

export interface NamedProviderEntry {
  name: string;
  enabled: boolean;
}

/**
 * The label for a provider type as a whole (used where several logins of one type share a
 * single node, such as the activity page's flow diagram), following the same rule the provider
 * list applies to each login: the product name when only one of that type is configured, the
 * user's own name for it once there is more than one to tell apart. OpenAI-compatible servers
 * are different products wearing the same type, so their given name is always shown instead of
 * a generic "OpenAI-compatible" label.
 */
export function providerTypeLabel(entries: readonly NamedProviderEntry[], type: string): string {
  const [only, ...rest] = entries;
  if (only === undefined) return PRODUCT[type] ?? type;
  if (rest.length === 0 && type !== "openai") return PRODUCT[type] ?? only.name;
  const active = entries.filter((e) => e.enabled).map((e) => e.name);
  return active.length > 0 ? active.join(", ") : (PRODUCT[type] ?? type);
}
