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

/** Cuts a transparent notch from the avatar's bottom-right corner so any row surface (default, hover, active) shows through. */
export function botAvatarCornerCutoutStyle(hasBadge: boolean): CSSProperties | undefined {
  if (!hasBadge) return undefined;
  const mask =
    "radial-gradient(circle at calc(100% - 3px) calc(100% - 3px), transparent 6px, #000 6.5px)";
  return {
    maskImage: mask,
    WebkitMaskImage: mask,
  };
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
        "relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg font-semibold text-xs tracking-tight ring-1 ring-inset ring-foreground/8 select-none dark:ring-white/10",
        isImage ? "bg-muted" : botAvatarToneClass(props.id || props.name),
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

const GROUP_FACE_GAP_PX = 1.5;

const GROUP_LAYOUTS: Record<1 | 2 | 3, readonly FaceSlot[]> = {
  1: [{ x: 2, y: 2, size: 28, fontSize: 12 }],
  2: [
    { x: 0, y: 1, size: 20, fontSize: 10 },
    { x: 12, y: 11, size: 20, fontSize: 10 },
  ],
  3: [
    { x: 7, y: 0, size: 17, fontSize: 9 },
    { x: 0, y: 14, size: 17, fontSize: 9 },
    { x: 15, y: 14, size: 17, fontSize: 9 },
  ],
};

function groupFaceOverlapMask(
  self: { readonly x: number; readonly y: number },
  above: readonly { readonly x: number; readonly y: number; readonly size: number }[],
  gap: number,
): CSSProperties {
  if (above.length === 0) return {};
  const cuts = above.map((other) => {
    const r = other.size / 2 + gap;
    const cx = other.x + other.size / 2 - self.x;
    const cy = other.y + other.size / 2 - self.y;
    return `radial-gradient(circle at ${cx}px ${cy}px, transparent ${r}px, #000 ${r + 0.5}px)`;
  });
  const maskImage = cuts.join(", ");
  return {
    maskImage,
    WebkitMaskImage: maskImage,
    ...(cuts.length > 1
      ? {
          maskComposite: "intersect" as const,
          WebkitMaskComposite: "source-in" as const,
        }
      : {}),
  };
}

export function OrcaGroupFaces(props: {
  readonly members: readonly WorkbenchSidebarMemberFace[];
  readonly fallbackName: string;
  readonly slot?: number;
  readonly ringClassName?: string;
  readonly className?: string;
}) {
  const slot = props.slot ?? 32;
  const scale = slot / 32;
  if (props.members.length === 0) {
    return (
      <OrcaBotAvatar
        id={props.fallbackName}
        name={props.fallbackName}
        className={cn("rounded-lg", props.className)}
        style={{ width: slot, height: slot }}
      />
    );
  }
  const hasOverflow = props.members.length > 3;
  const visibleMembers = hasOverflow ? props.members.slice(0, 2) : props.members.slice(0, 3);
  const count = (visibleMembers.length + (hasOverflow ? 1 : 0)) as 1 | 2 | 3;
  const scaledLayout = GROUP_LAYOUTS[count].map((box) => ({
    x: box.x * scale,
    y: box.y * scale,
    size: box.size * scale,
    fontSize: Math.max(8, Math.round(box.fontSize * scale)),
  }));
  const gap = GROUP_FACE_GAP_PX * scale;

  return (
    <span
      data-testid="orca-group-faces"
      className={cn("relative block shrink-0", props.className)}
      style={{ width: slot, height: slot }}
      aria-hidden="true"
    >
      {visibleMembers.map((member, index) => {
        const box = scaledLayout[index]!;
        const overlapMask = groupFaceOverlapMask(box, scaledLayout.slice(index + 1), gap);
        return (
          <OrcaBotAvatar
            key={member.id}
            id={member.id}
            name={member.name}
            avatar={member.avatar}
            className="absolute rounded-full ring-1 ring-inset ring-foreground/10 dark:ring-white/12"
            style={{
              left: box.x,
              top: box.y,
              width: box.size,
              height: box.size,
              fontSize: box.fontSize,
              ...overlapMask,
            }}
          />
        );
      })}
      {hasOverflow ? (
        <span
          className="absolute inline-flex items-center justify-center rounded-full bg-muted font-medium text-muted-foreground ring-1 ring-inset ring-foreground/10 select-none dark:ring-white/12"
          style={{
            left: scaledLayout[2]!.x,
            top: scaledLayout[2]!.y,
            width: scaledLayout[2]!.size,
            height: scaledLayout[2]!.size,
            fontSize: scaledLayout[2]!.fontSize,
          }}
        >
          +{props.members.length - 2}
        </span>
      ) : null}
    </span>
  );
}
