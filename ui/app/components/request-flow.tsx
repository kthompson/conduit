import { useEffect, useRef, useState } from "react";
import { modelBrand, PRODUCT, SvgBrandIcon } from "#app/components/brand-icon.tsx";

interface FlowRequest {
  id: string;
  session: string;
  model: string;
  provider: string | undefined;
  failedOver: string[];
  state: "pending" | "streaming" | "done" | "error";
  startedAt: number;
  endedAt: number | undefined;
}

interface Flow {
  providers: string[];
  /** The label to show for each provider node, following the provider list's naming rules. */
  labels: Record<string, string>;
  requests: FlowRequest[];
}

interface Session {
  id: string;
  model: string;
  requests: FlowRequest[];
  active: boolean;
}

const POLL_MS = 1000;
/** How long a request takes to travel from its session to its provider. */
const TRAVEL_MS = 900;
const WIDTH = 760;
const ROW = 44;
const NODE_H = 34;
const LEFT_W = 230;
const RIGHT_W = 190;
const PAD = 16;
/** More sessions than this and the diagram outgrows the page; the oldest fall off. */
const MAX_SESSIONS = 10;

const color = {
  pending: "var(--muted-foreground)",
  streaming: "var(--primary)",
  done: "var(--success)",
  error: "var(--destructive)",
} as const;

/** Polls the server for requests in flight; keeps the last answer when a poll fails. */
function useFlow(): Flow | undefined {
  const [flow, setFlow] = useState<Flow>();
  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      try {
        const res = await fetch("/ui/resources/activity", {
          headers: { accept: "application/json" },
        });
        if (res.ok && !stopped) setFlow((await res.json()) as Flow);
      } catch {
        // The server may be restarting; the next poll recovers.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  return flow;
}

/** How far along its path a request has travelled, eased toward `target` frame by frame. */
function useTravel(target: 0 | 1, resetKey: string): number {
  const [progress, setProgress] = useState(0);
  const current = useRef({ value: 0, key: resetKey });
  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (current.current.key !== resetKey) current.current = { value: 0, key: resetKey };
    let frame = 0;
    let last = performance.now();
    const step = (now: number) => {
      const c = current.current;
      const delta = (now - last) / TRAVEL_MS;
      last = now;
      c.value = reduced
        ? target
        : target > c.value
          ? Math.min(target, c.value + delta)
          : Math.max(target, c.value - delta);
      setProgress(c.value);
      if (c.value !== target) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, resetKey]);
  return progress;
}

type Point = { x: number; y: number };

/** Point at `t` on the cubic curve that leaves horizontally and arrives horizontally. */
function along(from: Point, to: Point, t: number): Point {
  const midX = (from.x + to.x) / 2;
  const u = 1 - t;
  const bez = (a: number, b: number, c: number, d: number) =>
    u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
  return { x: bez(from.x, midX, midX, to.x), y: bez(from.y, from.y, to.y, to.y) };
}

const curve = (from: Point, to: Point) => {
  const midX = (from.x + to.x) / 2;
  return `M ${from.x} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.x} ${to.y}`;
};

/** Greedily wraps `text` into lines of at most `maxChars` characters, breaking on spaces. */
function wrapText(text: string, maxChars: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * A request, drawn as a dot that travels from its session to the provider serving it. On arrival
 * it is absorbed (the provider's counter and the flowing line show it is still in flight), except
 * a failed request, which stays red at the provider's edge until it ages out.
 */
function RequestDot({ request, from, to }: { request: FlowRequest; from: Point; to: Point }) {
  const arrived = request.provider !== undefined;
  const progress = useTravel(arrived ? 1 : 0, `${request.id}:${request.provider}`);
  // Ease in and out so the dot accelerates off the session and settles onto the provider.
  const eased = progress * progress * (3 - 2 * progress);
  const { x, y } = along(from, to, eased);
  const absorbed = progress >= 0.999 && request.state !== "error";
  const ended = request.endedAt !== undefined;
  return (
    <g style={{ opacity: absorbed ? 0 : ended ? 0.5 : 1, transition: "opacity 350ms ease" }}>
      {ended || absorbed ? null : (
        <circle cx={x} cy={y} r={9} fill={color[request.state]} className="flow-halo" />
      )}
      <circle cx={x} cy={y} r={5} fill={color[request.state]} stroke="var(--card)" strokeWidth={2}>
        <title>{`${request.model} · ${request.state}`}</title>
      </circle>
    </g>
  );
}

/** The placeholder shown when no sessions have sent a request yet, wrapped to fit `maxWidth`. */
function EmptyState({ x, centerY, maxWidth }: { x: number; centerY: number; maxWidth: number }) {
  const lines = wrapText(
    "No requests right now. Sessions and the providers serving them appear here as clients call conduit.",
    Math.floor(maxWidth / 6),
  );
  const startY = centerY - ((lines.length - 1) * 16) / 2;
  return (
    <text x={x} y={startY} className="fill-muted-foreground text-[12px]">
      {lines.map((line, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- lines are a static word-wrap of fixed text, never reordered
        <tspan key={i} x={x} dy={i === 0 ? 0 : 16}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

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

/** Sessions on the left; the requests they send travel along curves to the provider on the right. */
export function RequestFlow() {
  const flow = useFlow();
  if (!flow) return <div className="h-40 animate-pulse rounded-xl border bg-card" />;

  const { providers } = flow;
  const sessions = groupSessions(flow.requests);
  const rows = Math.max(sessions.length, providers.length, 1);
  const height = PAD * 2 + rows * ROW;
  const rightX = WIDTH - RIGHT_W - PAD;
  const leftX = PAD;
  const slot = (height - PAD * 2) / Math.max(providers.length, 1);
  const providerY = (name: string) => PAD + slot * (Math.max(providers.indexOf(name), 0) + 0.5);
  const sessionY = (i: number) => PAD + i * ROW + ROW / 2;
  const live = flow.requests.filter((r) => r.endedAt === undefined).length;

  return (
    <div className="rounded-xl border bg-card p-4 text-card-foreground">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-medium">Live requests</h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {live === 0 ? "idle" : `${live} in flight`}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${WIDTH} ${height}`}
        className="w-full"
        role="img"
        aria-label="Sessions sending requests to providers"
      >
        {providers.map((name) => {
          const y = providerY(name);
          const load = flow.requests.filter(
            (r) => r.provider === name && r.endedAt === undefined,
          ).length;
          return (
            <g key={name} style={{ transform: `translate(${rightX}px, ${y - NODE_H / 2}px)` }}>
              <rect
                width={RIGHT_W}
                height={NODE_H}
                rx={10}
                className="fill-secondary"
                stroke={load > 0 ? "var(--primary)" : "var(--border)"}
                strokeWidth={load > 0 ? 2 : 1}
              />
              <SvgBrandIcon name={name} x={10} y={(NODE_H - 16) / 2} />
              <text x={34} y={NODE_H / 2 + 4} className="fill-foreground text-[12px] font-medium">
                {flow.labels[name] ?? PRODUCT[name] ?? name}
              </text>
              <text
                x={RIGHT_W - 12}
                y={NODE_H / 2 + 4}
                textAnchor="end"
                className="fill-muted-foreground text-[11px]"
              >
                {load}
              </text>
            </g>
          );
        })}
        {sessions.map((s, i) => {
          const y = sessionY(i);
          const from = { x: leftX + LEFT_W, y };
          // One line per provider this session has used; its requests ride along it.
          const used = [...new Set(s.requests.flatMap((r) => (r.provider ? [r.provider] : [])))];
          return (
            <g key={s.id}>
              {used.map((name) => {
                const to = { x: rightX, y: providerY(name) };
                const busy = s.requests.some((r) => r.provider === name && r.endedAt === undefined);
                return (
                  <path
                    key={name}
                    d={curve(from, to)}
                    fill="none"
                    stroke={busy ? "var(--primary)" : "var(--border)"}
                    strokeWidth={busy ? 2 : 1.5}
                    strokeDasharray={busy ? "5 7" : undefined}
                    strokeOpacity={busy ? 0.6 : 1}
                    className={busy ? "flow-line" : ""}
                  />
                );
              })}
              <g
                className="flow-node"
                style={{
                  transform: `translate(${leftX}px, ${y - NODE_H / 2}px)`,
                  opacity: s.active ? 1 : 0.55,
                }}
              >
                <rect
                  width={LEFT_W}
                  height={NODE_H}
                  rx={10}
                  className="fill-secondary"
                  stroke={s.active ? "var(--primary)" : "var(--border)"}
                />
                <SvgBrandIcon name={modelBrand(s.model)} x={10} y={(NODE_H - 16) / 2} />
                <text x={34} y={NODE_H / 2 + 4} className="fill-foreground font-mono text-[11px]">
                  {s.id}
                </text>
                <text
                  x={LEFT_W - 12}
                  y={NODE_H / 2 + 4}
                  textAnchor="end"
                  className="fill-muted-foreground text-[11px]"
                >
                  {s.model.length > 16 ? `${s.model.slice(0, 15)}…` : s.model}
                </text>
              </g>
              {s.requests.map((r) => (
                <RequestDot
                  key={r.id}
                  request={r}
                  from={from}
                  to={{ x: rightX, y: r.provider ? providerY(r.provider) : y }}
                />
              ))}
            </g>
          );
        })}
        {sessions.length === 0 ? (
          // Keep the empty-state message clear of the provider column on the right.
          <EmptyState x={leftX + 8} centerY={height / 2 + 4} maxWidth={rightX - leftX - 24} />
        ) : null}
      </svg>
    </div>
  );
}
