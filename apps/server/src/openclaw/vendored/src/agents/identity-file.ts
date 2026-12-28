// Copied from OpenClaw src/agents/identity-file.ts
// https://github.com/openclaw/openclaw at v2026.12.21, commit 65b513ad40242d1357f02104f3d2a30d1681f6d6.
// MIT License, Copyright (c) 2026 OpenClaw Foundation. Full text: THIRD_PARTY_NOTICES.md.
// Local changes: apps/server/src/openclaw/vendored/UPSTREAM.md.
import { normalizeLowercaseStringOrEmpty } from "../../packages/normalization-core/src/string-coerce.ts";

type AgentIdentityFile = {
  name?: string;
  emoji?: string;
  theme?: string;
  creature?: string;
  vibe?: string;
  avatar?: string;
};

const WRITABLE_IDENTITY_FIELDS = [
  ["name", "Name"],
  ["theme", "Theme"],
  ["emoji", "Emoji"],
  ["avatar", "Avatar"],
] as const satisfies ReadonlyArray<readonly [keyof AgentIdentityFile, string]>;

const RICH_IDENTITY_LABELS = ["name", "creature", "vibe", "theme", "emoji", "avatar"] as const;

function isRichIdentityLabel(label: string): label is (typeof RICH_IDENTITY_LABELS)[number] {
  return RICH_IDENTITY_LABELS.some((field) => field === label);
}

const IDENTITY_PLACEHOLDER_VALUES = new Set([
  "not set yet",
  "pick something you like",
  "ai? robot? familiar? ghost in the machine? something weirder?",
  "how do you come across? sharp? warm? chaotic? calm?",
  "your signature - pick one that feels right",
  "workspace-relative path, http(s) url, or data uri",
]);

export function sanitizeAgentIdentityLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeIdentityValue(value: string): string {
  let normalized = value.trim();
  normalized = normalized.replace(/^[*_`\s]+|[*_`\s]+$/g, "").trim();
  if (normalized.startsWith("(") && normalized.endsWith(")")) {
    normalized = normalized.slice(1, -1).trim();
  }
  normalized = normalized.replace(/[\u2013\u2014]/g, "-");
  return normalizeLowercaseStringOrEmpty(normalized.replace(/\s+/g, " "));
}

function normalizeIdentityLabel(label: string): string {
  return normalizeLowercaseStringOrEmpty(label.replace(/[*_`]/g, ""));
}

function parseIdentityLine(line: string): { label: string; value: string } | undefined {
  const cleaned = line
    .trim()
    .replace(/^\s*-\s*/, "")
    .replace(/^([*_`]+)([A-Za-z]+):\1/u, "$2:");
  const colonIndex = cleaned.indexOf(":");
  return colonIndex === -1
    ? undefined
    : {
        label: normalizeIdentityLabel(cleaned.slice(0, colonIndex)),
        value: cleaned.slice(colonIndex + 1),
      };
}

function stripIdentityValueDecoration(value: string): string {
  let cleaned = value.trim();
  for (;;) {
    const paired = cleaned.match(/^(\*{1,2}|_{1,2}|`+)([\s\S]+)\1$/u);
    const marker = paired?.[1];
    const inner = paired?.[2];
    if (!marker || inner === undefined) {
      return cleaned;
    }
    cleaned = inner.trim();
    if (marker.startsWith("`")) {
      return cleaned;
    }
  }
}

export function parseIdentityMarkdown(content: string): AgentIdentityFile | null {
  const identity: AgentIdentityFile = {};
  for (const line of content.split(/\r?\n/)) {
    const parsed = parseIdentityLine(line);
    if (!parsed) {
      continue;
    }
    const value = stripIdentityValueDecoration(parsed.value);
    if (!value || IDENTITY_PLACEHOLDER_VALUES.has(normalizeIdentityValue(value))) {
      continue;
    }
    if (isRichIdentityLabel(parsed.label)) {
      identity[parsed.label] = value;
    }
  }
  return Object.keys(identity).length > 0 ? identity : null;
}

function resolveIdentityInsertIndex(lines: string[]): number {
  const lastIdentityIndex = lines.findLastIndex((line) =>
    isRichIdentityLabel(parseIdentityLine(line)?.label ?? ""),
  );
  if (lastIdentityIndex >= 0) {
    return lastIdentityIndex + 1;
  }

  const headingIndex = lines.findIndex((line) => line.trim().startsWith("#"));
  if (headingIndex === -1) {
    return 0;
  }
  let insertIndex = headingIndex + 1;
  while (insertIndex < lines.length && lines[insertIndex]?.trim() === "") {
    insertIndex += 1;
  }
  return insertIndex;
}

export function mergeIdentityMarkdownContent(
  content: string | undefined,
  identity: Pick<AgentIdentityFile, "name" | "theme" | "emoji" | "avatar">,
): string {
  const nextLines = content
    ? content.replace(/\r\n/g, "\n").split("\n")
    : ["# IDENTITY.md - Agent Identity", ""];

  for (const [field, label] of WRITABLE_IDENTITY_FIELDS) {
    const value = identity[field]?.trim();
    if (!value) {
      continue;
    }
    const identityLine = `- ${label}: ${value}`;

    const matchingIndexes = nextLines.reduce<number[]>((indexes, line, index) => {
      if (line.trim().startsWith("-") && parseIdentityLine(line)?.label === field) {
        indexes.push(index);
      }
      return indexes;
    }, []);

    const [firstIndex, ...duplicateIndexes] = matchingIndexes;
    if (firstIndex !== undefined) {
      nextLines[firstIndex] = identityLine;
      for (const duplicateIndex of duplicateIndexes.toReversed()) {
        nextLines.splice(duplicateIndex, 1);
      }
      continue;
    }

    const insertIndex = resolveIdentityInsertIndex(nextLines);
    nextLines.splice(insertIndex, 0, identityLine);
  }

  return nextLines.join("\n").replace(/\n*$/, "\n");
}
