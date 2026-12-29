import { cn } from "#app/utils/cn.ts";

/** The conduit mark: a warp pipe, because a conduit is just a pipe for agents. */
export function PipeLogo({ className }: { className?: string }) {
  return (
    <svg role="img" aria-label="conduit" viewBox="0 0 24 24" className={cn("size-6", className)}>
      {/* rim */}
      <rect
        x="2"
        y="2"
        width="20"
        height="7"
        rx="1.5"
        fill="#3CB043"
        stroke="#145A24"
        strokeWidth="1"
      />
      <rect x="4" y="3.5" width="3.5" height="4" rx="0.5" fill="#6EE87A" opacity="0.65" />
      {/* body */}
      <rect
        x="5"
        y="8.5"
        width="14"
        height="13.5"
        rx="1"
        fill="#2E8B3D"
        stroke="#145A24"
        strokeWidth="1"
      />
      <rect x="6.5" y="9.5" width="2.5" height="11.5" fill="#5FD16C" opacity="0.6" />
      <rect x="15" y="9.5" width="2.5" height="11.5" fill="#1C5E28" opacity="0.5" />
    </svg>
  );
}
