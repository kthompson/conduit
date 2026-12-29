import { Server, Sparkles, SquareTerminal } from "lucide-react";
import { siClaude, siGithubcopilot, siGooglegemini } from "simple-icons";
import { cn } from "#app/utils/cn.ts";

const marks = {
  claude: siClaude,
  copilot: siGithubcopilot,
  gemini: siGooglegemini,
} as const;

const TINT: Record<string, string> = { claude: "#D97757", gemini: "#8E75B2" };

export const PRODUCT: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "GitHub Copilot",
  openai: "OpenAI-compatible",
};

/** Product marks
/** Product marks for the agents conduit fronts and the clients that talk to it. */
export function BrandIcon({ name, className }: { name: string; className?: string }) {
  if (name === "openai") return <Server aria-hidden className={cn("size-5", className)} />;
  const mark = marks[name as keyof typeof marks];
  // simple-icons has no OpenAI mark, so Codex gets a neutral terminal glyph.
  if (!mark) return <SquareTerminal aria-hidden className={cn("size-5", className)} />;
  return (
    <svg
      role="img"
      aria-hidden
      viewBox="0 0 24 24"
      fill="currentColor"
      className={cn("size-5", name === "claude" && "text-[#D97757]", className)}
    >
      <path d={mark.path} />
    </svg>
  );
}

/** The vendor behind a model id, as a name `BrandIcon` and `SvgBrandIcon` know. */
export function modelBrand(model: string): string {
  const id = model.toLowerCase();
  if (["claude", "opus", "sonnet", "haiku"].some((k) => id.includes(k))) return "claude";
  if (id.includes("gemini")) return "gemini";
  return "model";
}

/** `BrandIcon` for inside an <svg>, placed at (x, y). Models without a vendor mark get a sparkle. */
export function SvgBrandIcon({
  name,
  x,
  y,
  size = 16,
}: {
  name: string;
  x: number;
  y: number;
  size?: number;
}) {
  const mark = marks[name as keyof typeof marks];
  if (mark) {
    return (
      <svg x={x} y={y} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
        <path d={mark.path} fill={TINT[name] ?? "currentColor"} className="text-foreground" />
      </svg>
    );
  }
  const Glyph = name === "openai" ? Server : name === "codex" ? SquareTerminal : Sparkles;
  return (
    <Glyph aria-hidden x={x} y={y} width={size} height={size} className="text-muted-foreground" />
  );
}
