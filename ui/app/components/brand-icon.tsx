import { Server, SquareTerminal } from "lucide-react";
import { siClaude, siGithubcopilot } from "simple-icons";
import { cn } from "#app/utils/cn.ts";

const marks = {
  claude: siClaude,
  copilot: siGithubcopilot,
} as const;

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
