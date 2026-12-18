// 职责：N9 Bot 文件路径安全校验、MEMORY.md 格式化/解析与 Windows rename 重试辅助函数。
// 边界：纯工具层；Phase 2.3 已断开运行期磁盘自动双向同步，不再在运行期扫描或写回 n9-bots 目录（一次性导入/导出由 botBundleAdapter 承担）。
// oxlint-disable effecttsgo/node-builtin-import -- Path resolution and directory probing require Node fs/path.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { BotId } from "@n9tools/contracts";
import { readN9Env } from "@n9tools/shared/n9Env";
import { normalizeBotNoteText } from "./botNotes.ts";

const BOT_DIR_SLUG = /^[A-Za-z0-9._-]+$/u;
const MEMORY_DESCRIPTION_PREFIX = "One line per fact, newest first.";
const BOTS_DIR_ENV_SUFFIX = "BOTS_DIR";
const BOTS_DIR_NAME = "n9-bots";

const isDirectorySync = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch (_error) {
    return false;
  }
};

const existingBotsDirIn = (parent: string): string | null => {
  const candidate = NodePath.join(parent, BOTS_DIR_NAME);
  return isDirectorySync(candidate) ? candidate : null;
};

export const N9_BOT_MEMORY_HEADER =
  "# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n\n";

export interface ResolveN9BotsRootDirOptions {
  readonly baseDir?: string | null;
  readonly fallbackRootDir?: string | null;
}

export const resolveDefaultN9BotsRootDir = (
  options: ResolveN9BotsRootDirOptions = {},
): string | null => {
  const configured = readN9Env(process.env, BOTS_DIR_ENV_SUFFIX)?.trim();
  if (configured !== undefined && configured.length > 0) return NodePath.resolve(configured);
  const baseDir = options.baseDir?.trim();
  if (baseDir !== undefined && baseDir.length > 0) {
    return NodePath.join(NodePath.resolve(baseDir), BOTS_DIR_NAME);
  }
  let dir = NodePath.resolve(import.meta.dirname);
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = existingBotsDirIn(dir);
    if (candidate !== null) return candidate;
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const fallback = options.fallbackRootDir?.trim();
  return fallback !== undefined && fallback.length > 0 ? NodePath.resolve(fallback) : null;
};

export const isSafeBotSlug = (slug: string): boolean =>
  slug.length > 0 && !slug.startsWith(".") && BOT_DIR_SLUG.test(slug);

export const resolveBotDirectory = (botsRootDir: string, slug: string): string | null => {
  if (!isSafeBotSlug(slug)) return null;
  const root = NodePath.resolve(botsRootDir);
  const candidate = NodePath.resolve(root, slug);
  return NodePath.dirname(candidate) === root ? candidate : null;
};

export const normalizeN9BotName = (raw: string): string => raw.trim().replace(/\s+/gu, "_");

export const stableN9BotId = (rawId: string): BotId =>
  BotId.make(rawId.startsWith("bot:") ? rawId : `bot:n9:${rawId}`);

export function normalizeN9BotNoteText(text: string): string | null {
  return normalizeBotNoteText(text.replace(/\r\n?|\n/gu, " "));
}

export const parseN9BotMemory = (content: string): ReadonlyArray<string> => {
  const notes: Array<string> = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    let line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^#{1,6}(?:\s|$)/u.test(line)) continue;
    if (line.startsWith(MEMORY_DESCRIPTION_PREFIX)) continue;
    if (line.startsWith("- ")) line = line.slice(2).trim();
    if (line.length === 0) continue;
    notes.push(line);
  }
  return notes;
};

export const formatN9BotMemory = (notesNewestFirst: ReadonlyArray<string>): string =>
  `${N9_BOT_MEMORY_HEADER}${notesNewestFirst
    .map(normalizeN9BotNoteText)
    .filter((note): note is string => note !== null)
    .map((note) => `- ${note}\n`)
    .join("")}`;

export const N9_BOT_RENAME_RETRY_DELAYS_MS: ReadonlyArray<number> = [10, 20, 40, 80, 160];

export function isRetryableBotRenameError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === "EPERM" || code === "EBUSY";
}

export function botRenameRetryDelayMs(failureIndex: number): number | null {
  if (!Number.isInteger(failureIndex) || failureIndex < 0) return null;
  return N9_BOT_RENAME_RETRY_DELAYS_MS[failureIndex] ?? null;
}

export interface RenameWithRetryInput {
  readonly from: string;
  readonly to: string;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

export async function renameWithRetry(input: RenameWithRetryInput): Promise<void> {
  let failureIndex = 0;
  while (true) {
    try {
      await input.rename(input.from, input.to);
      return;
    } catch (error) {
      if (!isRetryableBotRenameError(error)) throw error;
      const delay = botRenameRetryDelayMs(failureIndex);
      if (delay === null) throw error;
      await input.sleep(delay);
      failureIndex += 1;
    }
  }
}
