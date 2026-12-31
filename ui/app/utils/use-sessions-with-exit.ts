import { useEffect, useRef, useState } from "react";

export interface FlowRequest {
  id: string;
  session: string;
  model: string;
  provider: string | undefined;
  failedOver: string[];
  state: "pending" | "streaming" | "done" | "error";
  startedAt: number;
  endedAt: number | undefined;
}

export interface Session {
  id: string;
  model: string;
  requests: FlowRequest[];
  active: boolean;
}

/** A session, plus when it was last active and whether it is on its way out. */
export type TrackedSession = Session & { lastActiveAt: number; leaving: boolean };

/**
 * How long an idle session lingers before fading, matching IDLE_MS in
 * `routes/resources/activity.ts` so a session stays visible for exactly as long as the
 * providers it used do.
 */
const SESSION_DWELL_MS = 15_000;
/** How long a session takes to fade out once its dwell time elapses. */
export const EXIT_MS = 450;

/** More sessions than this and the diagram outgrows the page; the oldest fall off. */
const MAX_SESSIONS = 10;

function groupSessions(requests: FlowRequest[]): Session[] {
  const sessions = new Map<string, Session>();
  for (const r of requests) {
    const s = sessions.get(r.session) ?? {
      id: r.session,
      model: r.model,
      requests: [],
      active: false,
    };
    s.requests.push(r);
    s.model = r.model;
    s.active ||= r.endedAt === undefined;
    sessions.set(r.session, s);
  }
  return [...sessions.values()].slice(-MAX_SESSIONS);
}

/**
 * Tracks sessions across polls so one doesn't just vanish the moment its last request ages out
 * of the server's snapshot: it keeps its last known state, waits out `SESSION_DWELL_MS` of
 * inactivity, then fades over `EXIT_MS` before being dropped.
 */
export function useSessionsWithExit(requests: FlowRequest[]): TrackedSession[] {
  const [sessions, setSessions] = useState<TrackedSession[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const now = Date.now();
    const live = groupSessions(requests);
    const liveById = new Map(live.map((s) => [s.id, s]));

    setSessions((prev) => {
      const next: TrackedSession[] = [];
      const seen = new Set<string>();
      for (const s of prev) {
        seen.add(s.id);
        const fresh = liveById.get(s.id);
        if (fresh) {
          // Still reported by the server; only a request in flight resets the idle clock.
          const timer = timers.current.get(s.id);
          if (timer) {
            clearTimeout(timer);
            timers.current.delete(s.id);
          }
          next.push({
            ...fresh,
            lastActiveAt: fresh.active ? now : s.lastActiveAt,
            leaving: false,
          });
          continue;
        }
        if (s.leaving) {
          next.push(s); // already fading out, its removal timer is running
          continue;
        }
        if (now - s.lastActiveAt < SESSION_DWELL_MS) {
          next.push(s); // gone from the snapshot, but still within its dwell window
          continue;
        }
        next.push({ ...s, leaving: true });
        const timer = setTimeout(() => {
          setSessions((cur) => cur.filter((x) => x.id !== s.id));
        }, EXIT_MS);
        timers.current.set(s.id, timer);
      }
      for (const s of live) {
        if (!seen.has(s.id)) next.push({ ...s, lastActiveAt: now, leaving: false });
      }
      return next;
    });
  }, [requests]);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) clearTimeout(t);
    };
  }, []);

  return sessions;
}
