// 职责：T4 Harness 对 appContext 的消费：读取驱动每轮写入的条目文件，去重后追加到系统提示。
// 边界：只在 Pi 进程内运行；文件读取由调用方注入，缺失或损坏时静默跳过，不影响回合。
// 不变量：内容不变不重发；换新会话与压缩完成后全量重发；房间身份条目单独返回，供静态前缀冻结。

import { fnv1a64 } from "@t4tools/harness-core/context";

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

/** Injected or stray closing tags must stay inert inside the data envelope. */
export function escapeAppContextBody(text: string): string {
  return text.replace(/<(\/?)(external_[A-Za-z0-9_-]*)/gu, "&lt;$1$2");
}

export function renderAppContextEntries(entries: ReadonlyArray<T4AppContextEntry>): string {
  if (entries.length === 0) return "";
  const blocks = entries.map((entry) => {
    const tag = fnv1a64(`${entry.key}\u0000${entry.text}`).slice(0, 16);
    return [
      `<external_t4_app_context_${tag} key="${escapeAppContextBody(entry.key)}">`,
      escapeAppContextBody(entry.text),
      `</external_t4_app_context_${tag}>`,
    ].join("\n");
  });
  return blocks.join("\n\n");
}

export interface SelectedAppContext {
  readonly fresh: ReadonlyArray<T4AppContextEntry>;
  readonly seenAfter: ReadonlyMap<string, string>;
}

/** A key is resent only when its digest changed; a new session starts with an empty map. */
export function selectUnseenAppContext(
  entries: ReadonlyArray<T4AppContextEntry>,
  seen: ReadonlyMap<string, string>,
): SelectedAppContext {
  const seenAfter = new Map(seen);
  const fresh: Array<T4AppContextEntry> = [];
  for (const entry of entries) {
    const digest = fnv1a64(entry.text);
    if (seenAfter.get(entry.key) === digest) continue;
    seenAfter.set(entry.key, digest);
    fresh.push(entry);
  }
  return { fresh, seenAfter };
}

export interface T4AppContextBindingOptions {
  /** Reads the current turn's appContext file; returns undefined when none was written. */
  readonly read: () => string | undefined;
}

/**
 * Remembers what the model has already seen. `reset` is called on a new native session and after
 * a compaction, which is exactly when the provider no longer holds the note.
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

  reset(): void {
    this.seen = new Map();
  }

  /** The text to append to the system prompt this turn, or "" when nothing is new. */
  takeAppend(): string {
    const parsed = parseAppContextFile(this.read());
    if (!this.identityRead) {
      this.identityRead = true;
      this.identity = parsed.identity;
    }
    const selected = selectUnseenAppContext(parsed.entries, this.seen);
    this.seen = new Map(selected.seenAfter);
    return renderAppContextEntries(selected.fresh);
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
