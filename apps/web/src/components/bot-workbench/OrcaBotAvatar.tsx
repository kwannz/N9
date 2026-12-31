import type { CSSProperties, ReactNode } from "react";

import { cn } from "../../lib/utils";
import type { WorkbenchSidebarMemberFace } from "./types";

const AVATAR_TONES = [
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-teal-500/15 text-teal-700 dark:text-teal-300",
  "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
  "bg-orange-500/15 text-orange-700 dark:text-orange-300",
] as const;

const AVATAR_RAIL_TONES = [
  "bg-emerald-500/35 dark:bg-emerald-400/30",
  "bg-sky-500/35 dark:bg-sky-400/30",
  "bg-amber-500/40 dark:bg-amber-400/30",
  "bg-violet-500/35 dark:bg-violet-400/30",
  "bg-rose-500/35 dark:bg-rose-400/30",
  "bg-teal-500/35 dark:bg-teal-400/30",
  "bg-indigo-500/35 dark:bg-indigo-400/30",
  "bg-orange-500/40 dark:bg-orange-400/30",
] as const;

function avatarToneIndex(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % AVATAR_TONES.length;
}

export function botAvatarToneClass(seed: string): string {
  return AVATAR_TONES[avatarToneIndex(seed)]!;
}

export function botAvatarRailClass(seed: string): string {
  return AVATAR_RAIL_TONES[avatarToneIndex(seed)]!;
}

function botAvatarInitial(name: string): string {
  const first = [...name.trim()][0];
  return first === undefined ? "?" : first.toLocaleUpperCase();
}

function isImageAvatarUrl(avatar: string | null | undefined): boolean {
  if (typeof avatar !== "string") return false;
  const trimmed = avatar.trim();
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:image/") ||
    trimmed.startsWith("/")
  );
}

export function OrcaBotAvatar(props: {
  readonly id: string;
  readonly name: string;
  readonly avatar?: string | null | undefined;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly badge?: ReactNode;
}) {
  const avatarText = typeof props.avatar === "string" ? props.avatar.trim() : "";
  const isImage = isImageAvatarUrl(avatarText);
  const displayGlyph =
    !isImage && avatarText.length > 0 ? avatarText : botAvatarInitial(props.name);

  return (
    <span
      className={cn(
        "relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md font-semibold text-xs select-none",
        isImage
          ? "bg-muted"
          : cn("border border-border/60", botAvatarToneClass(props.id || props.name)),
        props.className,
      )}
      style={props.style}
      aria-hidden="true"
    >
      {isImage ? (
        <img
          src={avatarText}
          alt=""
          className="size-full object-cover"
          loading="lazy"
          decoding="async"
        />
      ) : (
        <span className="leading-none">{displayGlyph}</span>
      )}
      {props.badge}
    </span>
  );
}

interface FaceSlot {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly fontSize: number;
}

const GROUP_LAYOUTS: Record<1 | 2 | 3, readonly FaceSlot[]> = {
  1: [{ x: 2, y: 2, size: 28, fontSize: 12 }],
  2: [
    { x: 0, y: 1, size: 20, fontSize: 10 },
    { x: 12, y: 11, size: 20, fontSize: 10 },
  ],
  3: [
    { x: 6, y: 0, size: 17, fontSize: 9 },
    { x: 0, y: 14, size: 17, fontSize: 9 },
    { x: 15, y: 14, size: 17, fontSize: 9 },
  ],
};

export function OrcaGroupFaces(props: {
  readonly members: readonly WorkbenchSidebarMemberFace[];
  readonly fallbackName: string;
  readonly slot?: number;
  readonly ringClassName?: string;
  readonly className?: string;
}) {
  const slot = props.slot ?? 32;
  const scale = slot / 32;
  const ringClass = props.ringClassName ?? "ring-sidebar";
  if (props.members.length === 0) {
    return (
      <OrcaBotAvatar
        id={props.fallbackName}
        name={props.fallbackName}
        className={cn("rounded-full", props.className)}
        style={{ width: slot, height: slot }}
      />
    );
  }
  const hasOverflow = props.members.length > 3;
  const visibleMembers = hasOverflow ? props.members.slice(0, 2) : props.members.slice(0, 3);
  const count = (visibleMembers.length + (hasOverflow ? 1 : 0)) as 1 | 2 | 3;
  const layout = GROUP_LAYOUTS[count];

  return (
    <span
      data-testid="orca-group-faces"
      className={cn("relative block shrink-0", props.className)}
      style={{ width: slot, height: slot }}
      aria-hidden="true"
    >
      {visibleMembers.map((member, index) => {
        const box = layout[index]!;
        return (
          <OrcaBotAvatar
            key={member.id}
            id={member.id}
            name={member.name}
            avatar={member.avatar}
            className={cn("absolute rounded-full ring-2", ringClass)}
            style={{
              left: box.x * scale,
              top: box.y * scale,
              width: box.size * scale,
              height: box.size * scale,
              fontSize: Math.max(8, Math.round(box.fontSize * scale)),
            }}
          />
        );
      })}
      {hasOverflow ? (
        <span
          className={cn(
            "absolute inline-flex items-center justify-center rounded-full border border-border/60 bg-muted font-medium text-muted-foreground ring-2 select-none",
            ringClass,
          )}
          style={{
            left: layout[2]!.x * scale,
            top: layout[2]!.y * scale,
            width: layout[2]!.size * scale,
            height: layout[2]!.size * scale,
            fontSize: Math.max(8, Math.round(layout[2]!.fontSize * scale)),
          }}
        >
          +{props.members.length - 2}
        </span>
      ) : null}
    </span>
  );
}
