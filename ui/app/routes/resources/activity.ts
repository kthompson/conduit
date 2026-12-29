import type { Route } from "./+types/activity.ts";
import { conduitContext } from "#app/context.ts";

/** A provider that has not served a request for this long is left off the diagram. */
const IDLE_MS = 30_000;

/** Requests in flight or just finished, polled by the home page's flow diagram. */
export function loader({ context }: Route.LoaderArgs) {
  const { router } = context.get(conduitContext);
  const active = new Set(router.activity.activeProviders(IDLE_MS));
  return Response.json(
    {
      providers: router
        .providerList()
        .map(([name]) => name)
        .filter((name) => active.has(name)),
      requests: router.activity.snapshot(),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
