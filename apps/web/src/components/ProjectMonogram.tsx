// 职责：为无自定义图标的项目渲染圆角方形动物剪影 SVG logo（保留原有主题色背景）。
// 边界：纯展示组件，不改变 ProjectMonogram 的 props 契约与 ProjectIcon 数据结构。
// 不变量：同一 (text, color) 确定性映射到同一动物形态，16×16 viewBox 在小尺寸下保持清晰可辨。
import type { ProjectIconColor } from "@n9tools/contracts";
import type { ReactNode } from "react";
import { projectIconColorClassName } from "../projectIconColors";
import { cn } from "~/lib/utils";

interface AnimalGlyph {
  readonly id: string;
  readonly render: () => ReactNode;
}

const ANIMAL_GLYPHS: ReadonlyArray<AnimalGlyph> = [
  {
    id: "cat",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M2.5 3.5L5.6 5.4H10.4L13.5 3.5V9.2C13.5 11.9 11 13.5 8 13.5C5 13.5 2.5 11.9 2.5 9.2ZM5.3 8.1A1 1 0 1 0 5.3 10.1A1 1 0 1 0 5.3 8.1ZM10.7 8.1A1 1 0 1 0 10.7 10.1A1 1 0 1 0 10.7 8.1Z"
      />
    ),
  },
  {
    id: "fox",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M2.2 3L6.1 5.6H9.9L13.8 3L12.7 9.1L8 13.7L3.3 9.1ZM5.7 7.9A0.9 0.9 0 1 0 5.7 9.7A0.9 0.9 0 1 0 5.7 7.9ZM10.3 7.9A0.9 0.9 0 1 0 10.3 9.7A0.9 0.9 0 1 0 10.3 7.9Z"
      />
    ),
  },
  {
    id: "bear",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M4.6 3.1A2 2 0 1 0 4.6 7.1A2 2 0 1 0 4.6 3.1ZM11.4 3.1A2 2 0 1 0 11.4 7.1A2 2 0 1 0 11.4 3.1ZM8 4.4A4.6 4.4 0 1 0 8 13.2A4.6 4.4 0 1 0 8 4.4ZM6.1 7.8A0.85 0.85 0 1 0 6.1 9.5A0.85 0.85 0 1 0 6.1 7.8ZM9.9 7.8A0.85 0.85 0 1 0 9.9 9.5A0.85 0.85 0 1 0 9.9 7.8Z"
      />
    ),
  },
  {
    id: "rabbit",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M5.4 1.8C6.3 1.8 6.8 3.2 6.8 5.2V6.6H9.2V5.2C9.2 3.2 9.7 1.8 10.6 1.8C11.5 1.8 12 3.2 12 5.4V8.8C12 11.4 10.3 13.4 8 13.4C5.7 13.4 4 11.4 4 8.8V5.4C4 3.2 4.5 1.8 5.4 1.8ZM6.2 8.7A0.8 0.8 0 1 0 6.2 10.3A0.8 0.8 0 1 0 6.2 8.7ZM9.8 8.7A0.8 0.8 0 1 0 9.8 10.3A0.8 0.8 0 1 0 9.8 8.7Z"
      />
    ),
  },
  {
    id: "owl",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M3.2 2.8L5.8 4.3H10.2L12.8 2.8V8.8C12.8 11.8 10.7 13.6 8 13.6C5.3 13.6 3.2 11.8 3.2 8.8ZM5.8 6.9A1.5 1.5 0 1 0 5.8 9.9A1.5 1.5 0 1 0 5.8 6.9ZM10.2 6.9A1.5 1.5 0 1 0 10.2 9.9A1.5 1.5 0 1 0 10.2 6.9ZM8 9.8L9 11.1H7Z"
      />
    ),
  },
  {
    id: "penguin",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M8 2.4C5.2 2.4 3.4 5 3.4 8.7C3.4 11.7 5.2 13.4 8 13.4C10.8 13.4 12.6 11.7 12.6 8.7C12.6 5 10.8 2.4 8 2.4ZM6 6.8A0.85 0.85 0 1 0 6 8.5A0.85 0.85 0 1 0 6 6.8ZM10 6.8A0.85 0.85 0 1 0 10 8.5A0.85 0.85 0 1 0 10 6.8ZM8 8.7L9.3 10.1H6.7Z"
      />
    ),
  },
  {
    id: "frog",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M4.8 3.6A1.9 1.9 0 1 0 4.8 7.4A1.9 1.9 0 1 0 4.8 3.6ZM11.2 3.6A1.9 1.9 0 1 0 11.2 7.4A1.9 1.9 0 1 0 11.2 3.6ZM8 5.2C4.7 5.2 2.4 7 2.4 9.3C2.4 11.7 4.7 13.4 8 13.4C11.3 13.4 13.6 11.7 13.6 9.3C13.6 7 11.3 5.2 8 5.2ZM4.8 4.9A0.65 0.65 0 1 0 4.8 6.2A0.65 0.65 0 1 0 4.8 4.9ZM11.2 4.9A0.65 0.65 0 1 0 11.2 6.2A0.65 0.65 0 1 0 11.2 4.9Z"
      />
    ),
  },
  {
    id: "whale",
    render: () => (
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M2.2 8.7C2.2 5.9 4.5 4.2 7.9 4.2C10.5 4.2 12.1 5.4 12.6 7.4L14.2 6.1L13.7 9.7L12.1 9.1C11.4 11.2 9.5 12.4 6.8 12.4C4.1 12.4 2.2 10.9 2.2 8.7ZM5.4 7.7A0.8 0.8 0 1 0 5.4 9.3A0.8 0.8 0 1 0 5.4 7.7Z"
      />
    ),
  },
];

function pickAnimalGlyph(text: string, color: ProjectIconColor): AnimalGlyph {
  const key = `${text}:${color}`;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % ANIMAL_GLYPHS.length;
  return ANIMAL_GLYPHS[index]!;
}

export function ProjectMonogram({
  text,
  color,
  className,
}: {
  readonly text: string;
  readonly color: ProjectIconColor;
  readonly className?: string | undefined;
}) {
  const animal = pickAnimalGlyph(text, color);
  // Wrap the tile to avoid menu/button SVG margin trimming.
  return (
    <span
      aria-hidden="true"
      data-slot="project-monogram"
      data-animal={animal.id}
      className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}
    >
      <svg
        viewBox="0 0 16 16"
        className={cn(
          "size-full overflow-hidden rounded-[25%] select-none",
          projectIconColorClassName(color),
        )}
        style={{
          backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)",
        }}
      >
        {animal.render()}
      </svg>
    </span>
  );
}
