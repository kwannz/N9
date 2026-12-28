// 职责：在 botsRootDir 与 SQLite 的 bots/bot_notes 之间双向同步 N9 Bot 文件，并管理内存态磁盘元数据。
// 边界：同步只涉及安全子目录下的 bot.json、SOUL.md、MEMORY.md；IDENTITY.md、AGENTS.md 只在用户查看或保存时读写，不参与同步；
//       不触碰 memory/**、specs/** 等其它历史文件，也不改 DB schema。
// 核心不变量：子目录 slug 必须安全且解析后严格是 root 直接子级；磁盘读前先 lstat 拒绝软链；写回用同目录临时文件 + 异步 rename 原子替换；
// 三文件 mtime 水位未变时扫描不读文件也不查 SQL；记事正文统一折行后入库并按 created_at, note_id 稳定排序。
// oxlint-disable effecttsgo/node-builtin-import -- Bot 文件同步需要目录扫描、lstat 防护与同目录临时文件 + rename 的原子写回。
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  BotId,
  ProviderInstanceId,
  type ModelSelection,
  type RoomBot,
  type RuntimeMode,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { readN9Env } from "@n9tools/shared/n9Env";
import { appendBotNote, deleteBotNote, normalizeBotNoteText, readBotNotes } from "./botNotes.ts";

const BOT_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
const BOT_DIR_SLUG = /^[A-Za-z0-9._-]+$/u;
const MEMORY_DESCRIPTION_PREFIX = "One line per fact, newest first.";
const IMPORTED_RUNTIME_MODE: RuntimeMode = "approval-required";
export const N9_BOT_SYNCED_FILE_MAX_BYTES = 1024 * 1024;
const DEFAULT_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-5",
};

const BOTS_DIR_ENV_SUFFIX = "BOTS_DIR";
const BOTS_DIR_NAME = "n9-bots";

/** `parent`'s n9-bots when it exists; null otherwise. */
const existingBotsDirIn = (parent: string): string | null => {
  const candidate = NodePath.join(parent, BOTS_DIR_NAME);
  return isDirectorySync(candidate) ? candidate : null;
};

export const botsDirIn = (parent: string): string => NodePath.join(parent, BOTS_DIR_NAME);
export const N9_BOT_MEMORY_HEADER =
  "# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n\n";

export interface N9BotMetadata {
  readonly sourceDir: string;
  readonly agentHint?: string;
  readonly avatar?: string;
}

export interface N9BotDiskWatermark {
  readonly botMtimeMs: number | null;
  readonly soulMtimeMs: number | null;
  readonly memoryMtimeMs: number | null;
}

export interface N9BotFileSyncState {
  readonly metadata: Map<BotId, N9BotMetadata>;
  readonly writtenAt: Map<string, number>;
  readonly syncedMtimes: Map<string, N9BotDiskWatermark>;
}

export const createN9BotFileSyncState = (): N9BotFileSyncState => ({
  metadata: new Map(),
  writtenAt: new Map(),
  syncedMtimes: new Map(),
});

export interface N9BotDiskEntry {
  readonly slug: string;
  readonly botJsonId: string | null;
  readonly name: string;
  readonly agentHint: string | null;
  readonly avatar: string | null;
  readonly soul: string | null;
  readonly memories: ReadonlyArray<string>;
  readonly memoryPresent: boolean;
  readonly botMtimeMs: number | null;
  readonly soulMtimeMs: number | null;
  readonly memoryMtimeMs: number | null;
}

const isDirectorySync = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch (_error) {
    return false;
  }
};

/** N9_BOTS_DIR 优先；打包部署给 baseDir 时用 baseDir/n9-bots，开发树向上寻找仓库根目录的 n9-bots。 */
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
    return botsDirIn(NodePath.resolve(baseDir));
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

/** Files a person reads and saves whole; the sync never looks at them. */
export type N9BotWorkspaceFile = "IDENTITY.md" | "AGENTS.md";
type N9BotSyncedFile = "bot.json" | "SOUL.md" | "MEMORY.md";

const resolveBotFilePath = (
  botsRootDir: string,
  slug: string,
  fileName: N9BotSyncedFile | N9BotWorkspaceFile,
): string | null => {
  const directory = resolveBotDirectory(botsRootDir, slug);
  if (directory === null) return null;
  const candidate = NodePath.join(directory, fileName);
  return NodePath.dirname(candidate) === directory ? candidate : null;
};

export const normalizeN9BotName = (raw: string): string => raw.trim().replace(/\s+/gu, "_");

/** bot.json 已带 bot: 前缀时保持原样，只有磁盘 slug 才补 bot:n9: 命名空间，避免双前缀断开关联。 */
export const stableN9BotId = (rawId: string): BotId =>
  BotId.make(rawId.startsWith("bot:") ? rawId : `bot:n9:${rawId}`);

/** 记事入库与磁盘写回共用同一折行规范：换行折为空格并裁剪空白。 */
export function normalizeN9BotNoteText(text: string): string | null {
  return normalizeBotNoteText(text.replace(/\r\n?|\n/gu, " "));
}

const n9BotNameForDisk = (rawName: string, fallbackSlug: string): string => {
  const normalized = normalizeN9BotName(rawName.length > 0 ? rawName : fallbackSlug);
  if (
    normalized.length > 0 &&
    normalized.length <= 40 &&
    BOT_NAME.test(normalized) &&
    normalized.toLowerCase() !== "everyone"
  ) {
    return normalized;
  }
  const sanitized = normalized
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/_+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 40);
  const fallback = fallbackSlug.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "bot";
  const candidate = sanitized.length > 0 ? sanitized : fallback;
  return candidate.toLowerCase() === "everyone" ? `${candidate.slice(0, 39)}_` : candidate;
};

const defaultModelForN9Agent = (agent: string | null | undefined): ModelSelection => {
  switch ((agent ?? "").trim().toLowerCase()) {
    case "pi":
      return { instanceId: ProviderInstanceId.make("pi"), model: "default" };
    case "codex":
      return { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" };
    case "antigravity":
      return { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-2.5-pro" };
    default:
      return DEFAULT_MODEL;
  }
};

const agentHintForModel = (model: ModelSelection): string => {
  switch (model.instanceId) {
    case "claudeAgent":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
      return "antigravity";
    // Bots saved while N9 Harness existed.
    case "n9":
      return "pi";
    default:
      return String(model.instanceId);
  }
};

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

interface RawBotJson {
  readonly id?: string;
  readonly name?: string;
  readonly agent?: string;
  readonly avatar?: string;
}

/** Null when the file is broken, as in the middle of an edit; its id is unknown until it is whole. */
const parseBotJson = (raw: string): RawBotJson | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const fields: { id?: string; name?: string; agent?: string; avatar?: string } = {};
    for (const key of ["id", "name", "agent", "avatar"] as const) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) fields[key] = value.trim();
    }
    return fields;
  } catch (_error) {
    return null;
  }
};

const isEnoent = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { readonly code?: unknown }).code === "ENOENT";

const lstatOrUndefined = async (path: string): Promise<NodeFS.Stats | undefined> => {
  try {
    return await NodeFSP.lstat(path);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    return undefined;
  }
};

interface RegularFileStat {
  readonly mtimeMs: number | null;
  readonly skipped: "symlink" | "non_file" | null;
}

const lstatRegularFile = async (path: string): Promise<RegularFileStat> => {
  const stats = await lstatOrUndefined(path);
  if (stats === undefined) return { mtimeMs: null, skipped: null };
  if (stats.isSymbolicLink()) return { mtimeMs: null, skipped: "symlink" };
  if (!stats.isFile()) return { mtimeMs: null, skipped: "non_file" };
  return { mtimeMs: stats.mtimeMs, skipped: null };
};

/** Null for a file N9 cannot read as text; decoding it loosely would write the damage back. */
const readRegularTextFile = async (path: string): Promise<string | null> => {
  try {
    if ((await NodeFSP.stat(path)).size > N9_BOT_SYNCED_FILE_MAX_BYTES) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(await NodeFSP.readFile(path));
  } catch (_error) {
    return null;
  }
};

/** 更新 bot.json 前先 lstat，软链或非普通文件一律按缺失处理，避免跟随链接读取。 */
const readSafeTextFile = async (path: string): Promise<string | null> => {
  const stat = await lstatRegularFile(path);
  if (stat.mtimeMs === null) return null;
  return readRegularTextFile(path);
};

const watermarkKey = (botsRootDir: string, slug: string): string =>
  `${NodePath.resolve(botsRootDir)}\u0000${slug}`;

const sameWatermark = (left: N9BotDiskWatermark | undefined, right: N9BotDiskWatermark): boolean =>
  left !== undefined &&
  left.botMtimeMs === right.botMtimeMs &&
  left.soulMtimeMs === right.soulMtimeMs &&
  left.memoryMtimeMs === right.memoryMtimeMs;

interface ScanN9BotsResult {
  readonly entries: ReadonlyArray<{
    readonly entry: N9BotDiskEntry;
    readonly watermark: N9BotDiskWatermark;
  }>;
  readonly warnings: ReadonlyArray<string>;
}

const scanN9BotsDirectory = async (
  botsRootDir: string,
  state: N9BotFileSyncState,
): Promise<ScanN9BotsResult> => {
  const root = NodePath.resolve(botsRootDir);
  let entries: ReadonlyArray<{ readonly name: string }>;
  try {
    entries = await NodeFSP.readdir(root, { withFileTypes: true });
  } catch (_error) {
    return { entries: [], warnings: [] };
  }
  const result: Array<{
    readonly entry: N9BotDiskEntry;
    readonly watermark: N9BotDiskWatermark;
  }> = [];
  const warnings: Array<string> = [];
  for (const dirent of entries) {
    if (!isSafeBotSlug(dirent.name)) continue;
    try {
      const directory = resolveBotDirectory(root, dirent.name);
      if (directory === null) continue;
      const directoryStats = await lstatOrUndefined(directory);
      if (directoryStats === undefined) continue;
      if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) {
        if (directoryStats.isSymbolicLink()) {
          warnings.push(`Skipped symbolic link bot folder: ${dirent.name}`);
        }
        continue;
      }
      const botJsonPath = NodePath.join(directory, "bot.json");
      const soulPath = NodePath.join(directory, "SOUL.md");
      const memoryPath = NodePath.join(directory, "MEMORY.md");
      const botStat = await lstatRegularFile(botJsonPath);
      const soulStat = await lstatRegularFile(soulPath);
      const memoryStat = await lstatRegularFile(memoryPath);
      if (botStat.skipped !== null) {
        warnings.push(`Skipped ${botStat.skipped} bot.json in ${dirent.name}`);
      }
      if (soulStat.skipped !== null) {
        warnings.push(`Skipped ${soulStat.skipped} SOUL.md in ${dirent.name}`);
      }
      if (memoryStat.skipped !== null) {
        warnings.push(`Skipped ${memoryStat.skipped} MEMORY.md in ${dirent.name}`);
      }
      const watermark: N9BotDiskWatermark = {
        botMtimeMs: botStat.mtimeMs,
        soulMtimeMs: soulStat.mtimeMs,
        memoryMtimeMs: memoryStat.mtimeMs,
      };
      if (
        watermark.botMtimeMs === null &&
        watermark.soulMtimeMs === null &&
        watermark.memoryMtimeMs === null
      ) {
        continue;
      }
      if (sameWatermark(state.syncedMtimes.get(watermarkKey(root, dirent.name)), watermark)) {
        continue;
      }
      const botJsonRaw = botStat.mtimeMs === null ? null : await readRegularTextFile(botJsonPath);
      const botJson =
        botStat.mtimeMs === null ? {} : botJsonRaw === null ? null : parseBotJson(botJsonRaw);
      if (botJson === null) {
        warnings.push(`Skipped ${dirent.name} until its bot.json can be read`);
        continue;
      }
      const soul = soulStat.mtimeMs === null ? null : await readRegularTextFile(soulPath);
      const memory = memoryStat.mtimeMs === null ? null : await readRegularTextFile(memoryPath);
      for (const [fileName, stat, text] of [
        ["SOUL.md", soulStat, soul],
        ["MEMORY.md", memoryStat, memory],
      ] as const) {
        if (stat.mtimeMs !== null && text === null) {
          warnings.push(`Left ${fileName} in ${dirent.name} alone: too large or not UTF-8 text`);
        }
      }
      result.push({
        entry: {
          slug: dirent.name,
          botJsonId: botJson.id ?? null,
          name: n9BotNameForDisk(botJson.name ?? dirent.name, dirent.name),
          agentHint: botJson.agent ?? null,
          avatar: botJson.avatar ?? null,
          soul,
          memories: memory === null ? [] : parseN9BotMemory(memory),
          memoryPresent: memory !== null,
          botMtimeMs: watermark.botMtimeMs,
          soulMtimeMs: watermark.soulMtimeMs,
          memoryMtimeMs: watermark.memoryMtimeMs,
        },
        watermark,
      });
    } catch (_error) {
      warnings.push(`Skipped unreadable N9 bot folder: ${dirent.name}`);
    }
  }
  result.sort((left, right) => left.entry.slug.localeCompare(right.entry.slug));
  return { entries: result, warnings };
};

const fileKey = (botsRootDir: string, slug: string, fileName: string): string =>
  `${NodePath.resolve(botsRootDir)}\u0000${slug}\u0000${fileName}`;

let tempFileCounter = 0;

export const N9_BOT_RENAME_RETRY_DELAYS_MS: ReadonlyArray<number> = [10, 20, 40, 80, 160];

/** 仅 Windows 上文件被杀软或索引器短暂占用时的瞬态错误值得重试；其它错误立即失败。 */
export function isRetryableBotRenameError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === "EPERM" || code === "EBUSY";
}

/** failureIndex 从 0 计；返回 null 表示重试次数用尽，必须上抛最后一次错误。 */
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

const sleep = (milliseconds: number): Promise<void> =>
  Effect.runPromise(Effect.sleep(Duration.millis(milliseconds)));

export const N9_BOT_WORKSPACE_FILE_MAX_BYTES = 64 * 1024;

/** Null when the file is missing, a link, not a plain file, or too large to be hand-written text. */
export const readN9BotWorkspaceFile = Effect.fn("n9BotFiles.readWorkspaceFile")(function* (
  botsRootDir: string,
  slug: string,
  fileName: N9BotWorkspaceFile,
) {
  const directory = resolveBotDirectory(botsRootDir, slug);
  const target = resolveBotFilePath(botsRootDir, slug, fileName);
  if (directory === null || target === null) return null;
  return yield* Effect.promise(async () => {
    if ((await lstatOrUndefined(directory))?.isDirectory() !== true) return null;
    const stats = await lstatOrUndefined(target);
    if (stats?.isFile() !== true || stats.size > N9_BOT_WORKSPACE_FILE_MAX_BYTES) return null;
    return readRegularTextFile(target);
  });
});

export const atomicWriteBotFile = Effect.fn("n9BotFiles.atomicWriteBotFile")(function* (
  botsRootDir: string,
  state: N9BotFileSyncState,
  slug: string,
  fileName: N9BotSyncedFile | N9BotWorkspaceFile,
  content: string,
) {
  const directory = resolveBotDirectory(botsRootDir, slug);
  if (directory === null) return false;
  const target = resolveBotFilePath(botsRootDir, slug, fileName);
  if (target === null) return false;
  return yield* Effect.promise(async () => {
    try {
      const existingDirectory = await lstatOrUndefined(directory);
      if (existingDirectory?.isSymbolicLink()) return false;
      if (existingDirectory === undefined) {
        await NodeFSP.mkdir(directory, { recursive: true });
      } else if (!existingDirectory.isDirectory()) {
        return false;
      }
      const existingTarget = await lstatOrUndefined(target);
      if (
        existingTarget !== undefined &&
        (existingTarget.isSymbolicLink() || !existingTarget.isFile())
      ) {
        return false;
      }
      if (
        existingTarget !== undefined &&
        fileName !== "IDENTITY.md" &&
        fileName !== "AGENTS.md" &&
        (await readRegularTextFile(target)) === null
      ) {
        return false;
      }
      tempFileCounter += 1;
      const temp = NodePath.join(directory, `.${fileName}.${process.pid}.${tempFileCounter}.tmp`);
      try {
        await NodeFSP.writeFile(temp, content, "utf8");
        await renameWithRetry({
          from: temp,
          to: target,
          rename: NodeFSP.rename,
          sleep,
        });
      } catch (error) {
        await NodeFSP.rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      if (fileName === "IDENTITY.md" || fileName === "AGENTS.md") return true;
      const writtenStats = await NodeFSP.stat(target);
      const written = writtenStats.mtimeMs;
      state.writtenAt.set(fileKey(botsRootDir, slug, fileName), written);
      const key = watermarkKey(botsRootDir, slug);
      const previous = state.syncedMtimes.get(key) ?? {
        botMtimeMs: null,
        soulMtimeMs: null,
        memoryMtimeMs: null,
      };
      state.syncedMtimes.set(
        key,
        fileName === "bot.json"
          ? { ...previous, botMtimeMs: written }
          : fileName === "SOUL.md"
            ? { ...previous, soulMtimeMs: written }
            : { ...previous, memoryMtimeMs: written },
      );
      return true;
    } catch (_error) {
      return false;
    }
  });
});

const wasSelfWritten = (
  botsRootDir: string,
  state: N9BotFileSyncState,
  slug: string,
  fileName: string,
  mtimeMs: number,
): boolean => {
  const recorded = state.writtenAt.get(fileKey(botsRootDir, slug, fileName));
  return mtimeMs === recorded;
};

const isoToMillis = (value: string): number =>
  DateTime.toEpochMillis(Option.getOrElse(DateTime.make(value), () => DateTime.makeUnsafe(0)));

const isoFromMillis = (millis: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(Math.floor(millis)));

/** A save dated after `now` was made under a clock set ahead, so it cannot outrank the file. */
const shouldSyncByMtime = (fileMtimeMs: number, updatedAt: string, now: string): boolean => {
  const updatedMs = isoToMillis(updatedAt);
  return updatedMs === 0 || updatedMs > isoToMillis(now) || fileMtimeMs >= updatedMs;
};

const slugBaseForBot = (name: string, botId: string): string => {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[-._]+|[-._]+$/gu, "")
    .slice(0, 60);
  if (isSafeBotSlug(ascii)) return ascii;
  const idPart =
    botId
      .replace(/[^A-Za-z0-9]/gu, "")
      .toLowerCase()
      .slice(-12) || "n9";
  return `bot-${idPart}`;
};

const serializeBotJson = (value: Record<string, unknown>): string =>
  `${JSON.stringify(value, null, 2)}\n`;

const serializeJsonValue = (value: unknown): string => JSON.stringify(value);

export interface CreateN9BotFilesInput {
  readonly botsRootDir: string;
  readonly state: N9BotFileSyncState;
  readonly botId: BotId;
  readonly name: string;
  readonly persona: string;
  readonly defaultModel: ModelSelection;
  readonly agentHint?: string;
  readonly avatar?: string;
}

export const createN9BotFilesOnDisk = Effect.fn("n9BotFiles.createN9BotFilesOnDisk")(function* (
  input: CreateN9BotFilesInput,
) {
  const root = NodePath.resolve(input.botsRootDir);
  const rootReady = yield* Effect.promise(async () => {
    try {
      await NodeFSP.mkdir(root, { recursive: true });
      return true;
    } catch (_error) {
      return false;
    }
  });
  if (!rootReady) return null;
  const usedDirs = new Set<string>();
  for (const metadata of input.state.metadata.values()) usedDirs.add(metadata.sourceDir);
  const base = slugBaseForBot(input.name, input.botId);
  let slug: string | null = null;
  for (let attempt = 1; attempt < 1_000; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const candidate = `${base.slice(0, 80 - suffix.length)}${suffix}`;
    if (!isSafeBotSlug(candidate) || usedDirs.has(candidate)) continue;
    const directory = resolveBotDirectory(root, candidate);
    if (directory === null) continue;
    const existing = yield* Effect.promise(() => lstatOrUndefined(directory));
    if (existing !== undefined) continue;
    slug = candidate;
    break;
  }
  if (slug === null) return null;
  const agentHint = input.agentHint ?? agentHintForModel(input.defaultModel);
  const metadata: N9BotMetadata = {
    sourceDir: slug,
    agentHint,
    ...(input.avatar === undefined ? {} : { avatar: input.avatar }),
  };
  const botJson: Record<string, unknown> = {
    id: input.botId,
    name: input.name,
    agent: agentHint,
    ...(input.avatar === undefined ? {} : { avatar: input.avatar }),
    members: [],
  };
  if (
    !(yield* atomicWriteBotFile(root, input.state, slug, "bot.json", serializeBotJson(botJson)))
  ) {
    return null;
  }
  if (!(yield* atomicWriteBotFile(root, input.state, slug, "SOUL.md", input.persona))) {
    return null;
  }
  if (!(yield* atomicWriteBotFile(root, input.state, slug, "MEMORY.md", formatN9BotMemory([])))) {
    return null;
  }
  input.state.metadata.set(input.botId, metadata);
  return metadata;
});

export interface UpdateN9BotFilesInput {
  readonly botsRootDir: string;
  readonly state: N9BotFileSyncState;
  readonly sourceDir: string;
  readonly botId: BotId;
  readonly name: string;
  readonly persona: string;
  readonly nameChanged: boolean;
  readonly personaChanged: boolean;
  readonly agentHint?: string;
  readonly avatar?: string;
}

/** Null when the file is there but broken: writing it anew would drop what the person had in it. */
const readBotJsonObject = async (directory: string): Promise<Record<string, unknown> | null> => {
  const path = NodePath.join(directory, "bot.json");
  if ((await lstatOrUndefined(path)) === undefined) return {};
  try {
    const parsed: unknown = JSON.parse((await readSafeTextFile(path)) ?? "");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (_error) {
    return null;
  }
};

export const updateN9BotFilesOnDisk = Effect.fn("n9BotFiles.updateN9BotFilesOnDisk")(function* (
  input: UpdateN9BotFilesInput,
) {
  const directory = resolveBotDirectory(input.botsRootDir, input.sourceDir);
  if (directory === null) return;
  if (input.personaChanged) {
    yield* atomicWriteBotFile(
      input.botsRootDir,
      input.state,
      input.sourceDir,
      "SOUL.md",
      input.persona,
    );
  }
  if (input.nameChanged) {
    const existing = yield* Effect.promise(() => readBotJsonObject(directory));
    if (existing === null) return;
    const next: Record<string, unknown> = { ...existing, name: input.name };
    if (typeof existing.id !== "string" || existing.id.trim().length === 0) next.id = input.botId;
    if (
      (typeof existing.agent !== "string" || existing.agent.trim().length === 0) &&
      input.agentHint !== undefined
    ) {
      next.agent = input.agentHint;
    }
    if (
      (typeof existing.avatar !== "string" || existing.avatar.trim().length === 0) &&
      input.avatar !== undefined
    ) {
      next.avatar = input.avatar;
    }
    yield* atomicWriteBotFile(
      input.botsRootDir,
      input.state,
      input.sourceDir,
      "bot.json",
      serializeBotJson(next),
    );
  }
});

export interface WriteN9BotMemoryInput {
  readonly botsRootDir: string;
  readonly state: N9BotFileSyncState;
  readonly sourceDir: string;
  readonly notesNewestFirst: ReadonlyArray<string>;
}

export const writeN9BotMemoryFile = Effect.fn("n9BotFiles.writeN9BotMemoryFile")(function* (
  input: WriteN9BotMemoryInput,
) {
  const target = resolveBotFilePath(input.botsRootDir, input.sourceDir, "MEMORY.md");
  // A note keeps a bounded copy of a long line, so several lines can share one note; the file
  // keeps each of them whole.
  const wholeLines = new Map<string, Set<string>>();
  const preservedHeadings = yield* Effect.promise(async () => {
    if (target === null) return [];
    const existing = await readSafeTextFile(target);
    if (existing === null) return [];
    for (const line of parseN9BotMemory(existing)) {
      const note = normalizeN9BotNoteText(line);
      if (note !== null) wholeLines.set(note, (wholeLines.get(note) ?? new Set()).add(line));
    }
    const headings = new Set<string>();
    for (const line of existing.split(/\r?\n/u)) {
      const heading = line.trim();
      if (!/^#{1,6}(?:\s|$)/u.test(heading)) continue;
      if (/^#\s+memory\s*$/iu.test(heading)) continue;
      headings.add(heading);
    }
    return [...headings];
  });
  const notesBlock = input.notesNewestFirst
    .map(normalizeN9BotNoteText)
    .filter((note): note is string => note !== null)
    .flatMap((note) => [...(wholeLines.get(note) ?? [note])])
    .map((line) => `- ${line}\n`)
    .join("");
  const content =
    preservedHeadings.length === 0
      ? `${N9_BOT_MEMORY_HEADER}${notesBlock}`
      : `${N9_BOT_MEMORY_HEADER}${preservedHeadings.map((heading) => `${heading}\n`).join("")}\n${notesBlock}`;
  return yield* atomicWriteBotFile(
    input.botsRootDir,
    input.state,
    input.sourceDir,
    "MEMORY.md",
    content,
  );
});

export const withN9BotMetadata = (bot: RoomBot, state: N9BotFileSyncState): RoomBot => {
  const metadata = state.metadata.get(bot.id);
  if (metadata === undefined) return bot;
  return {
    ...bot,
    sourceDir: metadata.sourceDir,
    ...(metadata.agentHint === undefined ? {} : { agentHint: metadata.agentHint }),
    ...(metadata.avatar === undefined ? {} : { avatar: metadata.avatar }),
  };
};

const uniqueBotName = (base: string, usedNames: ReadonlySet<string>): string => {
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tail = `_${suffix}`;
    const candidate = `${base.slice(0, 40 - tail.length)}${tail}`;
    if (!usedNames.has(candidate.toLowerCase()) && BOT_NAME.test(candidate)) return candidate;
  }
  return `${base.slice(0, 36)}_${NodeCrypto.randomUUID().slice(0, 3)}`.slice(0, 40);
};

/** 对齐磁盘 MEMORY.md 与 bot_notes：删除磁盘已移除的行，追加缺失行，顺序稳定且不覆盖历史格式。 */
export const reconcileBotMemoryNotes = Effect.fn("n9BotFiles.reconcileBotMemoryNotes")(
  function* (input: {
    readonly botId: BotId;
    readonly memories: ReadonlyArray<string>;
    readonly now: string;
  }): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient> {
    const desiredTexts: Array<string> = [];
    const desiredSet = new Set<string>();
    for (const rawText of input.memories) {
      const text = normalizeN9BotNoteText(rawText);
      if (text === null || desiredSet.has(text)) continue;
      desiredSet.add(text);
      desiredTexts.push(text);
    }
    const existing = yield* readBotNotes({ botId: input.botId });
    const survivingTexts = new Set<string>();
    let changed = false;
    for (const note of existing) {
      const normalized = normalizeN9BotNoteText(note.text) ?? note.text.trim();
      if (desiredSet.has(normalized)) {
        survivingTexts.add(normalized);
        continue;
      }
      const removed = yield* deleteBotNote({ botId: input.botId, noteId: note.noteId });
      if (removed) changed = true;
    }
    const baseMs = isoToMillis(input.now);
    for (const [index, text] of desiredTexts.entries()) {
      if (survivingTexts.has(text)) continue;
      const appended = yield* appendBotNote({
        noteId: `note:${NodeCrypto.randomUUID()}`,
        botId: input.botId,
        text,
        source: "person",
        createdAt: isoFromMillis(baseMs - (index + 1) * 1_000),
      });
      if (appended.created) changed = true;
    }
    return changed;
  },
);

interface SyncBotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly persona: string;
  readonly updated_at: string;
}

export interface SyncN9BotsFromDiskInput {
  readonly botsRootDir: string | null;
  readonly state: N9BotFileSyncState;
  readonly now: string;
}

export const syncN9BotsFromDisk = Effect.fn("n9BotFiles.syncN9BotsFromDisk")(function* (
  input: SyncN9BotsFromDiskInput,
): Effect.fn.Return<void, SqlError.SqlError, SqlClient.SqlClient> {
  const botsRootDir = input.botsRootDir;
  if (botsRootDir === null) return;
  const root = NodePath.resolve(botsRootDir);
  const scan = yield* Effect.promise(() => scanN9BotsDirectory(root, input.state));
  for (const warning of scan.warnings) {
    yield* Effect.logWarning(warning);
  }
  if (scan.entries.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<SyncBotRow>`
    SELECT bot_id, name, name_key, persona, updated_at FROM bots
  `;
  const byId = new Map(rows.map((row) => [row.bot_id, row]));
  const byName = new Map(rows.map((row) => [row.name_key, row]));
  const bySourceDir = new Map<string, string>();
  for (const [botId, metadata] of input.state.metadata) {
    if (byId.has(botId)) bySourceDir.set(metadata.sourceDir, botId);
  }
  const usedNames = new Set(rows.map((row) => row.name_key));
  for (const scanned of scan.entries) {
    const entry = scanned.entry;
    const syncOne = Effect.gen(function* () {
      const rawId = entry.botJsonId ?? entry.slug;
      const stableId = stableN9BotId(rawId);
      const candidateIds = [stableId];
      let row = candidateIds
        .map((candidate) => byId.get(candidate))
        .find((candidate) => candidate !== undefined);
      if (row === undefined) {
        const associatedId = bySourceDir.get(entry.slug);
        row = associatedId === undefined ? undefined : byId.get(associatedId);
      }
      if (row === undefined) {
        const sameName = byName.get(entry.name.toLowerCase());
        if (sameName !== undefined) {
          const existingMetadata = input.state.metadata.get(BotId.make(sameName.bot_id));
          if (existingMetadata === undefined || existingMetadata.sourceDir === entry.slug) {
            row = sameName;
          }
        }
      }
      const metadata: N9BotMetadata = {
        sourceDir: entry.slug,
        ...(entry.agentHint === null ? {} : { agentHint: entry.agentHint }),
        ...(entry.avatar === null ? {} : { avatar: entry.avatar }),
      };
      if (row === undefined) {
        const name = usedNames.has(entry.name.toLowerCase())
          ? uniqueBotName(entry.name, usedNames)
          : entry.name;
        const botId = stableId;
        const persona = entry.soul ?? "";
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, created_at, updated_at
          ) VALUES (
            ${botId}, ${name}, ${name.toLowerCase()}, ${persona},
            ${serializeJsonValue(defaultModelForN9Agent(entry.agentHint))}, ${IMPORTED_RUNTIME_MODE},
            ${input.now}, ${input.now}
          )
        `;
        const inserted: SyncBotRow = {
          bot_id: botId,
          name,
          name_key: name.toLowerCase(),
          persona,
          updated_at: input.now,
        };
        byId.set(botId, inserted);
        byName.set(inserted.name_key, inserted);
        usedNames.add(inserted.name_key);
        input.state.metadata.set(BotId.make(botId), metadata);
        bySourceDir.set(entry.slug, botId);
        if (entry.memoryPresent) {
          yield* reconcileBotMemoryNotes({
            botId: BotId.make(botId),
            memories: entry.memories,
            now: input.now,
          });
        }
        return;
      }
      const botId = BotId.make(row.bot_id);
      input.state.metadata.set(botId, metadata);
      bySourceDir.set(entry.slug, row.bot_id);
      let persona = row.persona;
      let updatedAt = row.updated_at;
      let changed = false;
      if (
        entry.soul !== null &&
        entry.soulMtimeMs !== null &&
        entry.soul !== row.persona &&
        !wasSelfWritten(botsRootDir, input.state, entry.slug, "SOUL.md", entry.soulMtimeMs) &&
        shouldSyncByMtime(entry.soulMtimeMs, row.updated_at, input.now)
      ) {
        persona = entry.soul;
        changed = true;
      }
      if (
        entry.memoryPresent &&
        entry.memoryMtimeMs !== null &&
        !wasSelfWritten(botsRootDir, input.state, entry.slug, "MEMORY.md", entry.memoryMtimeMs)
      ) {
        const memoryChanged = yield* reconcileBotMemoryNotes({
          botId,
          memories: entry.memories,
          now: input.now,
        });
        if (memoryChanged) changed = true;
      }
      if (changed) {
        updatedAt = input.now;
        yield* sql`
          UPDATE bots SET persona = ${persona}, updated_at = ${updatedAt}
          WHERE bot_id = ${row.bot_id}
        `;
        const next: SyncBotRow = { ...row, persona, updated_at: updatedAt };
        byId.set(row.bot_id, next);
        byName.set(row.name_key, next);
      }
    });
    yield* syncOne.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          input.state.syncedMtimes.set(watermarkKey(root, entry.slug), scanned.watermark);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to sync an N9 bot folder", {
          slug: entry.slug,
          cause: String(cause),
        }),
      ),
    );
  }
});
