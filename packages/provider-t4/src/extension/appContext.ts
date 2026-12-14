// 职责：T4 Harness 对 appContext 的消费：读取驱动每轮写入的条目文件，去重后渲染成数据信封。
// 边界：只在 Pi 进程内运行；文件读取由调用方注入，缺失或损坏时静默跳过，不影响回合。
// 不变量：每轮只返回自上次交付后新增或变化的条目；reset 后全量重发；信封复用压缩模块的统一转义。

import { fnv1a64 } from "@t4tools/harness-core/context";

import { wrapEnvelope } from "../../../harness-core/src/compaction/envelopes.ts";

export interface T4AppContextEntry {
  readonly key: string;
  readonly text: string;
  readonly updatedAt?: string;
}

export interface ParsedAppContextFile {
  /** The identity slice written for T4 Harness; null when the delivery has none. */
  readonly identity: string | null;
  readonly entries: ReadonlyArray<T4AppContextEntry>;
}

const IDENTITY_KEY = /^room_identity_/u;

function isEntry(value: unknown): value is T4AppContextEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "key" in value &&
    typeof value.key === "string" &&
    value.key.length > 0 &&
    "text" in value &&
    typeof value.text === "string"
  );
}

/** Parses the driver's per-turn file; anything unreadable yields no context rather than an error. */
export function parseAppContextFile(raw: string | undefined): ParsedAppContextFile {
  if (raw === undefined || raw.trim() === "") return { identity: null, entries: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { identity: null, entries: [] };
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && "entries" in parsed
      ? parsed.entries
      : [];
  if (!Array.isArray(entries)) return { identity: null, entries: [] };
  const valid = entries.filter(isEntry);
  const identity = valid.find((entry) => IDENTITY_KEY.test(entry.key))?.text ?? null;
  return {
    identity: identity === null || identity.trim() === "" ? null : identity,
    entries: valid.filter((entry) => !IDENTITY_KEY.test(entry.key) && entry.text.trim() !== ""),
  };
}

/** 追加到上下文提醒的 appContext 总量上限；超出时按条目边界截断，绝不切断信封。 */
export const APP_CONTEXT_RENDER_LIMIT = 64 * 1024;
const APP_CONTEXT_TRUNCATION_MARKER = "... [appContext truncated]";

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function entryTag(entry: T4AppContextEntry): string {
  return fnv1a64(`${entry.key}\u0000${entry.text}`).slice(0, 16);
}

interface RenderedAppContext {
  readonly body: string;
  readonly rendered: ReadonlyArray<T4AppContextEntry>;
  readonly skipped: ReadonlyArray<T4AppContextEntry>;
}

function renderAppContext(entries: ReadonlyArray<T4AppContextEntry>): RenderedAppContext {
  if (entries.length === 0) return { body: "", rendered: [], skipped: [] };
  const blocks: string[] = [];
  const rendered: Array<T4AppContextEntry> = [];
  const skipped: Array<T4AppContextEntry> = [];
  let length = 0;
  let truncated = false;
  for (const entry of entries) {
    const tag = entryTag(entry);
    const block = wrapEnvelope(
      `<external_t4_app_context_${tag} key="${escapeAttribute(entry.key)}">`,
      `</external_t4_app_context_${tag}>`,
      entry.text,
    );
    if (block.length > APP_CONTEXT_RENDER_LIMIT) {
      // 单条就超过上限的条目永远塞不进信封；跳过并记入 skipped，避免每轮只剩 marker。
      skipped.push(entry);
      continue;
    }
    const cost = blocks.length === 0 ? block.length : block.length + "\n\n".length;
    if (length + cost > APP_CONTEXT_RENDER_LIMIT) {
      truncated = true;
      break;
    }
    blocks.push(block);
    rendered.push(entry);
    length += cost;
  }
  if (truncated || skipped.length > 0) blocks.push(APP_CONTEXT_TRUNCATION_MARKER);
  return { body: blocks.join("\n\n"), rendered, skipped };
}

export function renderAppContextEntries(entries: ReadonlyArray<T4AppContextEntry>): string {
  return renderAppContext(entries).body;
}

export interface T4AppContextDelta {
  readonly entries: ReadonlyArray<T4AppContextEntry>;
  readonly body: string;
  /** 只有正文真正写入上下文提醒后才把条目标记为已交付。 */
  commit(): void;
}

export interface T4AppContextBindingOptions {
  /** Reads the current turn's appContext file; returns undefined when none was written. */
  readonly read: () => string | undefined;
}

/**
 * Tracks which appContext entries the conversation already holds. `reset` is called on a new
 * native session and after compaction, when the provider no longer holds the earlier note.
 */
export class T4AppContextBinding {
  private readonly read: () => string | undefined;
  private seen = new Map<string, string>();
  private identity: string | null = null;
  private identityRead = false;

  constructor(options: T4AppContextBindingOptions) {
    this.read = options.read;
  }

  get identityText(): string | null {
    this.loadIdentity();
    return this.identity;
  }

  /** 新会话或压缩后清空已交付记录，使当前条目在下一条提醒里全量重发。 */
  reset(): void {
    this.seen = new Map();
  }

  /** 返回尚未交付的新增/变更条目；不修改状态，调用方在提醒追加成功后再 commit。 */
  pendingReminder(): T4AppContextDelta | undefined {
    const parsed = parseAppContextFile(this.read());
    if (!this.identityRead) {
      this.identityRead = true;
      this.identity = parsed.identity;
    }
    const candidates = parsed.entries.filter(
      (entry) => this.seen.get(entry.key) !== fnv1a64(entry.text),
    );
    const { body, rendered, skipped } = renderAppContext(candidates);
    if (body === "") return undefined;
    let committed = false;
    return {
      entries: rendered,
      body,
      commit: () => {
        if (committed) return;
        committed = true;
        for (const entry of rendered) this.seen.set(entry.key, fnv1a64(entry.text));
        // 受上限拒绝的超大条目也要记为已消费，否则每轮只渲染出 marker 无限重复。
        for (const entry of skipped) this.seen.set(entry.key, fnv1a64(entry.text));
      },
    };
  }

  /** 兼容直接消费方：取出待交付正文并立即记为已交付；重复调用在 reset 前返回 ""。 */
  takeAppend(): string {
    const delta = this.pendingReminder();
    if (delta === undefined) return "";
    delta.commit();
    return delta.body;
  }

  private loadIdentity(): void {
    if (this.identityRead) return;
    this.identityRead = true;
    this.identity = parseAppContextFile(this.read()).identity;
  }
}

export function createT4AppContextBinding(
  options: T4AppContextBindingOptions,
): T4AppContextBinding {
  return new T4AppContextBinding(options);
}
