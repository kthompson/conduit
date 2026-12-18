import { createContext } from "react-router";
import type { ProviderRegistry } from "../../src/providers/registry.ts";
import type { ModelRouter } from "../../src/routing/router.ts";

/** What conduit hands the UI for every request. */
export interface ConduitContext {
  registry: ProviderRegistry;
  /** Which providers serve each model; the Models page edits its chains and aliases. */
  router: ModelRouter;
  /** When set, the UI asks for it once and remembers the browser with a signed cookie. */
  apiKey: string | undefined;
  /** Vite dev server in use: relaxes CSP for HMR. */
  dev: boolean;
  cspReportOnly: boolean;
}

export const conduitContext = createContext<ConduitContext>();
