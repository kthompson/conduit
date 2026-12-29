import { randomUUID } from "node:crypto";
import type { ProviderName } from "../config.ts";

/** How long a finished request stays in the snapshot, so a client can show it leaving. */
const LINGER_MS = 6_000;
const RECENT_LIMIT = 50;

export type RequestState = "pending" | "streaming" | "done" | "error";

export interface RequestActivity {
  /** Short and unique per request. */
  id: string;
  /** The conversation the request belongs to; every turn of it shares this. */
  session: string;
  model: string;
  /** The provider serving it now; undefined until one answers, moves on failover. */
  provider: ProviderName | undefined;
  /** Providers that failed before this one took over. */
  failedOver: ProviderName[];
  state: RequestState;
  startedAt: number;
  endedAt: number | undefined;
}

/** Handle one turn uses to report its progress. */
export interface ActivityHandle {
  attempt(provider: ProviderName): void;
  failed(provider: ProviderName): void;
  streaming(): void;
  finish(state: "done" | "error"): void;
}

/** Remembers requests that are in flight or just finished, for the home page's live flow. */
export class ActivityTracker {
  private readonly requests = new Map<string, RequestActivity>();
  private readonly lastUsed = new Map<ProviderName, number>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  start(model: string, session: string): ActivityHandle {
    const id = randomUUID().slice(0, 8);
    const request: RequestActivity = {
      id,
      session,
      model,
      provider: undefined,
      failedOver: [],
      state: "pending",
      startedAt: this.now(),
      endedAt: undefined,
    };
    this.requests.set(id, request);
    return {
      attempt: (provider) => {
        request.provider = provider;
        this.lastUsed.set(provider, this.now());
      },
      failed: (provider) => {
        request.failedOver.push(provider);
      },
      streaming: () => {
        if (request.state === "pending") request.state = "streaming";
      },
      finish: (state) => {
        if (request.endedAt !== undefined) return;
        request.state = state;
        request.endedAt = this.now();
        if (request.provider !== undefined) this.lastUsed.set(request.provider, request.endedAt);
      },
    };
  }

  /** Providers with a request in flight or one that ended within `withinMs`. */
  activeProviders(withinMs: number): ProviderName[] {
    const cutoff = this.now() - withinMs;
    const names = new Set<ProviderName>();
    for (const [name, at] of this.lastUsed) if (at >= cutoff) names.add(name);
    for (const r of this.requests.values()) {
      if (r.endedAt === undefined && r.provider !== undefined) names.add(r.provider);
    }
    return [...names];
  }

  /** Requests in flight plus those that ended recently, oldest first. */
  snapshot(): RequestActivity[] {
    const cutoff = this.now() - LINGER_MS;
    for (const [id, r] of this.requests) {
      if (r.endedAt !== undefined && r.endedAt < cutoff) this.requests.delete(id);
    }
    // A runaway client must not grow this without bound.
    const all = [...this.requests.values()];
    for (const r of all.slice(0, Math.max(0, all.length - RECENT_LIMIT * 4))) {
      if (r.endedAt !== undefined) this.requests.delete(r.id);
    }
    return structuredClone([...this.requests.values()]);
  }
}
