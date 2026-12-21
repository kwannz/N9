// 职责：把两次快照的可访问性树压缩成差异文本，并按会话记住上一次完整返回的树。
// 边界：只处理文本与内存基线；何时更新基线由 ComputerUseService 决定。
// 不变量：新增或移动过的元素必须回退为整棵树；基线只能是代理真正收到过的完整树。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerSnapshotResult, ComputerWindowInfo } from "../protocol.ts";

// Every provider renders `<tabs><index> <role> ...` element lines between a header and a footer.
type TreeElement = {
  index: number;
  depth: number;
  // The element line plus any unindexed lines that follow it, such as omitted-tab notes.
  lines: string[];
};

type TreeText = {
  header: string[];
  elements: TreeElement[];
  footer: string[];
};

const ELEMENT_LINE = /^(\t*)(\d+)(?= |$)/u;

function parseTreeText(treeText: string): TreeText {
  const lines = treeText.split("\n");
  const first = lines.findIndex((line) => ELEMENT_LINE.test(line));
  if (first === -1) {
    return { header: lines, elements: [], footer: [] };
  }
  const lastElement = lines.findLastIndex((line) => ELEMENT_LINE.test(line));
  // The footer starts at the first blank line after the last element; anything else between
  // elements belongs to the element above, including names that carried raw newlines.
  const blank = lines.indexOf("", lastElement);
  const footerStart = blank === -1 ? lines.length : blank;
  const elements: TreeElement[] = [];
  for (const line of lines.slice(first, footerStart)) {
    const match = ELEMENT_LINE.exec(line);
    if (match) {
      elements.push({ index: Number(match[2]), depth: (match[1] ?? "").length, lines: [line] });
    } else {
      elements.at(-1)?.lines.push(line);
    }
  }
  return { header: lines.slice(0, first), elements, footer: lines.slice(footerStart) };
}

function joinTreeText(header: string[], body: string[], footer: string[]): string {
  return [...trimTrailingBlank(header), "", ...body, ...footer].join("\n");
}

function trimTrailingBlank(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") {
    end -= 1;
  }
  return lines.slice(0, end);
}

const MAX_BASELINES = 32;
// Matches the provider snapshot caches: older element indexes are refused by actions anyway.
const MAX_BASELINE_AGE_MS = 2 * 60 * 1000;
// A diff that rewrites most of the tree is harder to read than the tree itself.
const MAX_DIFF_TO_FULL_RATIO = 0.5;

type TreeDiff = { text: string; changed: number; added: number; removed: number };

// Added or moved controls need the full tree so omitted lines cannot hide their location.
export function diffTreeText(previous: string, next: string): TreeDiff | null {
  const before = parseTreeText(previous);
  const after = parseTreeText(next);
  if (before.elements.length === 0 || after.elements.length === 0) {
    return null;
  }
  const beforeParents = elementParents(before.elements);
  const afterParents = elementParents(after.elements);
  const afterIndexes = new Set(after.elements.map((element) => element.index));
  const retainedBefore = before.elements.filter((element) => afterIndexes.has(element.index));
  const body: string[] = [];
  let changed = 0;
  for (const [position, element] of after.elements.entries()) {
    const old = retainedBefore[position];
    if (
      !old ||
      old.index !== element.index ||
      old.depth !== element.depth ||
      beforeParents.get(element.index) !== afterParents.get(element.index)
    ) {
      return null;
    }
    if (old.lines.join("\n") !== element.lines.join("\n")) {
      changed += 1;
      body.push(...element.lines.map((line) => `~ ${line}`));
    }
  }
  const removedIndexes = before.elements
    .map((element) => element.index)
    .filter((index) => !afterIndexes.has(index));
  if (removedIndexes.length > 0) {
    body.push(`- ${formatIndexRanges(removedIndexes)}`);
  }
  const summary = { changed, added: 0, removed: removedIndexes.length };
  if (body.length === 0) {
    return {
      ...summary,
      text: joinTreeText(
        after.header,
        ["No change in the accessibility tree since the previous snapshot."],
        after.footer,
      ),
    };
  }
  const text = joinTreeText(
    after.header,
    [
      "Changes since the previous snapshot (~ changed, - removed). Unchanged elements are omitted and keep their indexes.",
      ...body,
    ],
    after.footer,
  );
  return text.length > next.length * MAX_DIFF_TO_FULL_RATIO ? null : { ...summary, text };
}

function elementParents(elements: TreeElement[]): Map<number, number | undefined> {
  const parents = new Map<number, number | undefined>();
  const path: number[] = [];
  for (const element of elements) {
    path.length = Math.min(path.length, element.depth);
    parents.set(element.index, path.at(-1));
    path[element.depth] = element.index;
  }
  return parents;
}

function formatIndexRanges(indexes: number[]): string {
  const sorted = [...indexes].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0] ?? 0;
  let end = start;
  for (const index of sorted.slice(1)) {
    if (index === end + 1) {
      end = index;
      continue;
    }
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    start = index;
    end = index;
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges.join(", ");
}

type Baseline = {
  windowKey: string;
  snapshotId: string;
  treeText: string;
  createdAtMs: number;
};

// Remembers the last full tree returned per snapshot namespace and app process.
export class TreeBaselines {
  readonly #entries = new Map<string, Baseline>();

  apply<T extends ComputerSnapshotResult>(
    params: { readonly session?: string; readonly treeDiff?: boolean },
    result: T,
    nowMs: number,
  ): T {
    const { snapshot } = result;
    // A subtree is not what the agent knows about the window, so it is neither a baseline nor a diff.
    if (snapshot.rootElementIndex !== undefined) return result;
    const key = `${params.session ?? ""}\u0000${snapshot.app.pid}`;
    const windowKey = snapshotWindowKey(snapshot.window);
    this.#prune(nowMs);
    const previous = this.#entries.get(key);
    this.#entries.delete(key);
    this.#entries.set(key, {
      windowKey,
      snapshotId: snapshot.id,
      treeText: snapshot.treeText,
      createdAtMs: nowMs,
    });
    if (params.treeDiff !== true || !previous || previous.windowKey !== windowKey) return result;
    const diff = diffTreeText(previous.treeText, snapshot.treeText);
    if (!diff) return result;
    const { text, ...summary } = diff;
    return {
      ...result,
      snapshot: {
        ...snapshot,
        treeText: text,
        treeDiff: { baseSnapshotId: previous.snapshotId, ...summary },
      },
    };
  }

  #prune(nowMs: number): void {
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size >= MAX_BASELINES || entry.createdAtMs < nowMs - MAX_BASELINE_AGE_MS) {
        this.#entries.delete(key);
      }
    }
  }
}

function snapshotWindowKey(window: ComputerWindowInfo): string {
  if (window.id != null) return `id:${window.id}`;
  return window.index != null ? `index:${window.index}` : "window";
}
