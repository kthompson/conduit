import type { Route } from "./+types/activity.ts";
import { conduitContext } from "#app/context.ts";
import { providerTypeLabel } from "#app/utils/provider-label.ts";

/** A provider that has not served a request for this long is left off the diagram. */
const IDLE_MS = 30_000;

/** Requests in flight or just finished, polled by the home page's flow diagram. */
export function loader({ context }: Route.LoaderArgs) {
  const { router, registry } = context.get(conduitContext);
  const active = new Set(router.activity.activeProviders(IDLE_MS));
  const providers = router
    .providerList()
    .map(([name]) => name)
    .filter((name) => active.has(name));
  const entries = registry.store.list();
  const labels = Object.fromEntries(
    providers.map((name) => [
      name,
      providerTypeLabel(
        entries.filter((e) => e.type === name),
        name,
      ),
    ]),
  );
  return Response.json(
    {
      providers,
      labels,
      requests: router.activity.snapshot(),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
