// 职责：在 botsRootDir 与 SQLite 的 bots/bot_notes 之间双向同步 T4 Bot 文件，并管理内存态磁盘元数据。
// 边界：只读写安全子目录下的 bot.json、SOUL.md、MEMORY.md；不触碰 AGENTS.md、memory/**、specs/** 等其它历史文件，也不改 DB schema。
// 核心不变量：子目录 slug 必须安全且解析后严格是 root 直接子级；磁盘写回用同目录临时文件 + rename 原子替换；记录自写回 mtime 防止同步抖动。
// oxlint-disable effecttsgo/node-builtin-import -- Bot 文件同步需要目录扫描与同目录临时文件 + renameSync 的原子写回，Effect FileSystem 无法提供同等保证。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  BotId,
  ProviderInstanceId,
  type ModelSelection,
  type RoomBot,
  type RuntimeMode,
} from "@t4tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { appendBotNote } from "./botNotes.ts";

const BOT_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
const BOT_DIR_SLUG = /^[A-Za-z0-9._-]+$/u;
const MEMORY_DESCRIPTION_PREFIX = "One line per fact, newest first.";
const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
const DEFAULT_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("t4"),
  model: "deepseek-chat",
};

const T4_BOTS_DIR_ENV = "T4_BOTS_DIR";
export const T4_BOT_MEMORY_HEADER =
  "# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n\n";

export interface T4BotMetadata {
  readonly sourceDir: string;
  readonly agentHint?: string;
  readonly avatar?: string;
}

export interface T4BotFileSyncState {
  readonly metadata: Map<BotId, T4BotMetadata>;
  readonly writtenAt: Map<string, number>;
}

export const createT4BotFileSyncState = (): T4BotFileSyncState => ({
  metadata: new Map(),
  writtenAt: new Map(),
});

export interface T4BotDiskEntry {
  readonly slug: string;
  readonly botJsonId: string | null;
  readonly name: string;
  readonly agentHint: string | null;
  readonly avatar: string | null;
  readonly soul: string | null;
  readonly memories: ReadonlyArray<string>;
  readonly soulMtimeMs: number | null;
  readonly memoryMtimeMs: number | null;
}

const isDirectory = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch (_error) {
    return false;
  }
};

/** 向上查找仓库根目录的 t4-bots；T4_BOTS_DIR 可显式覆盖，找不到时返回 null。 */
export const resolveDefaultT4BotsRootDir = (): string | null => {
  const configured = process.env[T4_BOTS_DIR_ENV]?.trim();
  if (configured !== undefined && configured.length > 0) return NodePath.resolve(configured);
  let dir = NodePath.resolve(import.meta.dirname);
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = NodePath.join(dir, "t4-bots");
    if (isDirectory(candidate)) return candidate;
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
};

export const isSafeBotSlug = (slug: string): boolean =>
  slug.length > 0 && !slug.startsWith(".") && BOT_DIR_SLUG.test(slug);

export const resolveBotDirectory = (botsRootDir: string, slug: string): string | null => {
  if (!isSafeBotSlug(slug)) return null;
  const root = NodePath.resolve(botsRootDir);
  const candidate = NodePath.resolve(root, slug);
  return NodePath.dirname(candidate) === root ? candidate : null;
};

const resolveBotFilePath = (
  botsRootDir: string,
  slug: string,
  fileName: "bot.json" | "SOUL.md" | "MEMORY.md",
): string | null => {
  const directory = resolveBotDirectory(botsRootDir, slug);
  if (directory === null) return null;
  const candidate = NodePath.join(directory, fileName);
  return NodePath.dirname(candidate) === directory ? candidate : null;
};

export const normalizeT4BotName = (raw: string): string => raw.trim().replace(/\s+/gu, "_");

const t4BotNameForDisk = (rawName: string, fallbackSlug: string): string => {
  const normalized = normalizeT4BotName(rawName.length > 0 ? rawName : fallbackSlug);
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

const defaultModelForT4Agent = (agent: string | null | undefined): ModelSelection => {
  switch ((agent ?? "").trim().toLowerCase()) {
    case "pi":
      return { instanceId: ProviderInstanceId.make("t4"), model: "deepseek-chat" };
    case "claude":
      return { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet-4-5" };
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
    case "t4":
      return "pi";
    default:
      return String(model.instanceId);
  }
};

export const parseT4BotMemory = (content: string): ReadonlyArray<string> => {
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

export const formatT4BotMemory = (notesNewestFirst: ReadonlyArray<string>): string =>
  `${T4_BOT_MEMORY_HEADER}${notesNewestFirst
    .map((note) => note.trim().replace(/\r?\n/gu, " "))
    .filter((note) => note.length > 0)
    .map((note) => `- ${note}\n`)
    .join("")}`;

interface RawBotJson {
  readonly id?: string;
  readonly name?: string;
  readonly agent?: string;
  readonly avatar?: string;
}

const parseBotJson = (raw: string): RawBotJson => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const fields: { id?: string; name?: string; agent?: string; avatar?: string } = {};
    for (const key of ["id", "name", "agent", "avatar"] as const) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) fields[key] = value.trim();
    }
    return fields;
  } catch (_error) {
    return {};
  }
};

const readTextFile = (path: string): string | null => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch (_error) {
    return null;
  }
};

const readMtimeMs = (path: string): number | null => {
  try {
    return NodeFS.statSync(path).mtimeMs;
  } catch (_error) {
    return null;
  }
};

const scanT4BotsDirectory = (botsRootDir: string): ReadonlyArray<T4BotDiskEntry> => {
  const root = NodePath.resolve(botsRootDir);
  let entries: ReadonlyArray<{ readonly name: string; isDirectory: () => boolean }>;
  try {
    entries = NodeFS.readdirSync(root, { withFileTypes: true });
  } catch (_error) {
    return [];
  }
  const result: Array<T4BotDiskEntry> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeBotSlug(entry.name)) continue;
    const directory = resolveBotDirectory(root, entry.name);
    if (directory === null) continue;
    const botJsonPath = NodePath.join(directory, "bot.json");
    const soulPath = NodePath.join(directory, "SOUL.md");
    const memoryPath = NodePath.join(directory, "MEMORY.md");
    const botJsonRaw = readTextFile(botJsonPath);
    const botJson = botJsonRaw === null ? {} : parseBotJson(botJsonRaw);
    const soul = readTextFile(soulPath);
    const memory = readTextFile(memoryPath);
    result.push({
      slug: entry.name,
      botJsonId: botJson.id ?? null,
      name: t4BotNameForDisk(botJson.name ?? entry.name, entry.name),
      agentHint: botJson.agent ?? null,
      avatar: botJson.avatar ?? null,
      soul,
      memories: memory === null ? [] : parseT4BotMemory(memory),
      soulMtimeMs: soul === null ? null : readMtimeMs(soulPath),
      memoryMtimeMs: memory === null ? null : readMtimeMs(memoryPath),
    });
  }
  return result.sort((left, right) => left.slug.localeCompare(right.slug));
};

const fileKey = (botsRootDir: string, slug: string, fileName: string): string =>
  `${NodePath.resolve(botsRootDir)}\u0000${slug}\u0000${fileName}`;

let tempFileCounter = 0;

const atomicWriteBotFile = (
  botsRootDir: string,
  state: T4BotFileSyncState,
  slug: string,
  fileName: "bot.json" | "SOUL.md" | "MEMORY.md",
  content: string,
): boolean => {
  const directory = resolveBotDirectory(botsRootDir, slug);
  if (directory === null) return false;
  try {
    const existing = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) return false;
    if (existing === undefined) NodeFS.mkdirSync(directory, { recursive: true });
    const target = resolveBotFilePath(botsRootDir, slug, fileName);
    if (target === null) return false;
    tempFileCounter += 1;
    const temp = NodePath.join(directory, `.${fileName}.${process.pid}.${tempFileCounter}.tmp`);
    try {
      NodeFS.writeFileSync(temp, content, "utf8");
      NodeFS.renameSync(temp, target);
    } catch (error) {
      NodeFS.rmSync(temp, { force: true });
      throw error;
    }
    const written = NodeFS.statSync(target).mtimeMs;
    state.writtenAt.set(fileKey(botsRootDir, slug, fileName), written);
    return true;
  } catch (_error) {
    return false;
  }
};

const wasSelfWritten = (
  botsRootDir: string,
  state: T4BotFileSyncState,
  slug: string,
  fileName: string,
  mtimeMs: number,
): boolean => {
  const recorded = state.writtenAt.get(fileKey(botsRootDir, slug, fileName));
  return recorded !== undefined && mtimeMs <= recorded;
};

const isoToMillis = (value: string): number =>
  DateTime.toEpochMillis(Option.getOrElse(DateTime.make(value), () => DateTime.makeUnsafe(0)));

const isoFromMillis = (millis: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(Math.floor(millis)));

const shouldSyncByMtime = (fileMtimeMs: number, updatedAt: string): boolean => {
  const updatedMs = isoToMillis(updatedAt);
  return updatedMs === 0 || fileMtimeMs >= updatedMs;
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
      .slice(-12) || "t4";
  return `bot-${idPart}`;
};

const serializeBotJson = (value: Record<string, unknown>): string =>
  `${JSON.stringify(value, null, 2)}\n`;

const serializeJsonValue = (value: unknown): string => JSON.stringify(value);

export interface CreateT4BotFilesInput {
  readonly botsRootDir: string;
  readonly state: T4BotFileSyncState;
  readonly botId: BotId;
  readonly name: string;
  readonly persona: string;
  readonly defaultModel: ModelSelection;
  readonly agentHint?: string;
  readonly avatar?: string;
}

export const createT4BotFilesOnDisk = (input: CreateT4BotFilesInput): T4BotMetadata | null => {
  const root = NodePath.resolve(input.botsRootDir);
  try {
    NodeFS.mkdirSync(root, { recursive: true });
  } catch (_error) {
    return null;
  }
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
    const existing = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
    if (existing !== undefined) continue;
    slug = candidate;
    break;
  }
  if (slug === null) return null;
  const agentHint = input.agentHint ?? agentHintForModel(input.defaultModel);
  const metadata: T4BotMetadata = {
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
  const written =
    atomicWriteBotFile(root, input.state, slug, "bot.json", serializeBotJson(botJson)) &&
    atomicWriteBotFile(root, input.state, slug, "SOUL.md", input.persona) &&
    atomicWriteBotFile(root, input.state, slug, "MEMORY.md", formatT4BotMemory([]));
  if (!written) return null;
  input.state.metadata.set(input.botId, metadata);
  return metadata;
};

export interface UpdateT4BotFilesInput {
  readonly botsRootDir: string;
  readonly state: T4BotFileSyncState;
  readonly sourceDir: string;
  readonly botId: BotId;
  readonly name: string;
  readonly persona: string;
  readonly nameChanged: boolean;
  readonly personaChanged: boolean;
  readonly agentHint?: string;
  readonly avatar?: string;
}

const readBotJsonObject = (directory: string): Record<string, unknown> => {
  const raw = readTextFile(NodePath.join(directory, "bot.json"));
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (_error) {
    return {};
  }
};

export const updateT4BotFilesOnDisk = (input: UpdateT4BotFilesInput): void => {
  const directory = resolveBotDirectory(input.botsRootDir, input.sourceDir);
  if (directory === null) return;
  if (input.personaChanged) {
    atomicWriteBotFile(input.botsRootDir, input.state, input.sourceDir, "SOUL.md", input.persona);
  }
  if (input.nameChanged) {
    const existing = readBotJsonObject(directory);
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
    atomicWriteBotFile(
      input.botsRootDir,
      input.state,
      input.sourceDir,
      "bot.json",
      serializeBotJson(next),
    );
  }
};

export interface WriteT4BotMemoryInput {
  readonly botsRootDir: string;
  readonly state: T4BotFileSyncState;
  readonly sourceDir: string;
  readonly notesNewestFirst: ReadonlyArray<string>;
}

export const writeT4BotMemoryFile = (input: WriteT4BotMemoryInput): boolean =>
  atomicWriteBotFile(
    input.botsRootDir,
    input.state,
    input.sourceDir,
    "MEMORY.md",
    formatT4BotMemory(input.notesNewestFirst),
  );

export const withT4BotMetadata = (bot: RoomBot, state: T4BotFileSyncState): RoomBot => {
  const metadata = state.metadata.get(bot.id);
  if (metadata === undefined) return bot;
  return {
    ...bot,
    sourceDir: metadata.sourceDir,
    ...(metadata.agentHint === undefined ? {} : { agentHint: metadata.agentHint }),
    ...(metadata.avatar === undefined ? {} : { avatar: metadata.avatar }),
  };
};

const fnv1aHex = (value: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
};

const uniqueBotName = (base: string, usedNames: ReadonlySet<string>): string => {
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tail = `_${suffix}`;
    const candidate = `${base.slice(0, 40 - tail.length)}${tail}`;
    if (!usedNames.has(candidate.toLowerCase()) && BOT_NAME.test(candidate)) return candidate;
  }
  return `${base.slice(0, 36)}_${fnv1aHex(base).slice(0, 3)}`.slice(0, 40);
};

const appendMemoryNotes = Effect.fn("t4BotFiles.appendMemoryNotes")(function* (input: {
  readonly botId: BotId;
  readonly slug: string;
  readonly memories: ReadonlyArray<string>;
  readonly now: string;
}): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient> {
  let createdAny = false;
  const baseMs = isoToMillis(input.now);
  for (const [index, rawText] of input.memories.entries()) {
    const text = rawText.trim();
    if (text.length === 0) continue;
    const appended = yield* appendBotNote({
      noteId: `note:t4:${input.slug}:${fnv1aHex(text)}`,
      botId: input.botId,
      text,
      source: "person",
      createdAt: isoFromMillis(baseMs - index * 1_000),
    });
    if (appended.created) createdAny = true;
  }
  return createdAny;
});

interface SyncBotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly persona: string;
  readonly updated_at: string;
}

export interface SyncT4BotsFromDiskInput {
  readonly botsRootDir: string | null;
  readonly state: T4BotFileSyncState;
  readonly now: string;
}

export const syncT4BotsFromDisk = Effect.fn("t4BotFiles.syncT4BotsFromDisk")(function* (
  input: SyncT4BotsFromDiskInput,
): Effect.fn.Return<void, SqlError.SqlError, SqlClient.SqlClient> {
  if (input.botsRootDir === null) return;
  const sql = yield* SqlClient.SqlClient;
  const entries = scanT4BotsDirectory(input.botsRootDir);
  if (entries.length === 0) return;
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
  for (const entry of entries) {
    const rawId = entry.botJsonId ?? entry.slug;
    const stableId = `bot:t4:${rawId}`;
    const candidateIds = [stableId, ...(rawId.startsWith("bot:") ? [rawId] : [])];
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
    const metadata: T4BotMetadata = {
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
          ${serializeJsonValue(defaultModelForT4Agent(entry.agentHint))}, ${DEFAULT_RUNTIME_MODE},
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
      if (entry.memories.length > 0) {
        yield* appendMemoryNotes({
          botId: BotId.make(botId),
          slug: entry.slug,
          memories: entry.memories,
          now: input.now,
        });
      }
      continue;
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
      !wasSelfWritten(input.botsRootDir, input.state, entry.slug, "SOUL.md", entry.soulMtimeMs) &&
      shouldSyncByMtime(entry.soulMtimeMs, row.updated_at)
    ) {
      persona = entry.soul;
      changed = true;
    }
    if (
      entry.memories.length > 0 &&
      entry.memoryMtimeMs !== null &&
      !wasSelfWritten(
        input.botsRootDir,
        input.state,
        entry.slug,
        "MEMORY.md",
        entry.memoryMtimeMs,
      ) &&
      shouldSyncByMtime(entry.memoryMtimeMs, row.updated_at)
    ) {
      const added = yield* appendMemoryNotes({
        botId,
        slug: entry.slug,
        memories: entry.memories,
        now: input.now,
      });
      if (added) changed = true;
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
  }
});
