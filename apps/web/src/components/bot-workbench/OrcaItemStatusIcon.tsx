import { CircleCheckIcon, CircleSlashIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import type { WorkbenchItemStatus } from "./types";

const BOX = "size-2.5 shrink-0";

export function OrcaItemStatusIcon(props: {
  readonly status: WorkbenchItemStatus;
  readonly stale?: boolean;
  readonly className?: string;
}) {
  const { status, stale = false, className } = props;
  switch (status) {
    case "needs_you":
      return (
        <span
          aria-hidden="true"
          className={cn(
            BOX,
            "rounded-full",
            stale ? "bg-muted-foreground/60" : "bg-agent-question",
            className,
          )}
        />
      );
    case "working":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={4.8}
          className={cn(BOX, "overflow-visible text-agent-working", className)}
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 4.4a7.6 7.6 0 0 1 0 15.2z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "waiting":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={4.8}
          className={cn(BOX, "overflow-visible text-muted-foreground", className)}
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M4.4 12a7.6 7.6 0 0 0 15.2 0z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "planned":
      return (
        <span
          aria-hidden="true"
          className={cn(
            BOX,
            "rounded-full border-2 border-dashed border-muted-foreground",
            className,
          )}
        />
      );
    case "done":
      return (
        <CircleCheckIcon
          aria-hidden="true"
          size={10}
          strokeWidth={2}
          absoluteStrokeWidth
          className={cn(BOX, "text-success-foreground", className)}
        />
      );
    case "canceled":
      return (
        <CircleSlashIcon
          aria-hidden="true"
          size={10}
          strokeWidth={2}
          absoluteStrokeWidth
          className={cn(BOX, "text-muted-foreground", className)}
        />
      );
  }
}
