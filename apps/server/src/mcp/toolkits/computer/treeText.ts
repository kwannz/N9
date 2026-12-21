// 职责：解析、筛选、分页并按字节预算截断无障碍树文本；computer_state、computer_act 与 computer_wait 共用。
// 边界：纯文本函数，不读桌面；元素行格式 `<tabs><index> <role> ...` 由各平台 provider 保证。
// 不变量：截断只发生在行边界（单行超长时才切行内），结果字节数不超过预算，元素序号从不改写。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { splitsSurrogatePair } from "@n9tools/shared/assistantCitations";

export interface ComputerTreeElement {
  readonly index: number;
  readonly depth: number;
  /** The element line plus unindexed lines after it, such as a name's own line breaks. */
  readonly lines: ReadonlyArray<string>;
}

const ELEMENT_LINE = /^(\t*)(\d+)(?= |$)/u;

export const parseComputerTreeText = (treeText: string) => {
  const lines = treeText.split("\n");
  const first = lines.findIndex((line) => ELEMENT_LINE.test(line));
  if (first === -1) return { header: lines, elements: [], footer: [] };
  const last = lines.findLastIndex((line) => ELEMENT_LINE.test(line));
  const blank = lines.indexOf("", last);
  const footerStart = blank === -1 ? lines.length : blank;
  const elements: Array<ComputerTreeElement & { readonly lines: Array<string> }> = [];
  for (const line of lines.slice(first, footerStart)) {
    const match = ELEMENT_LINE.exec(line);
    if (match) {
      elements.push({ index: Number(match[2]), depth: match[1]!.length, lines: [line] });
    } else {
      elements.at(-1)?.lines.push(line);
    }
  }
  return { header: lines.slice(0, first), elements, footer: lines.slice(footerStart) };
};

const elementText = (element: ComputerTreeElement) =>
  element.lines[0]!.trimStart().replace(/^\d+ ?/u, "");

/** Case-insensitive, over each element's line without its index. */
export const computerTreeElementsMatching = <T extends ComputerTreeElement>(
  elements: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> => {
  const needle = query.toLowerCase();
  return elements.filter((element) => elementText(element).toLowerCase().includes(needle));
};

// For providers without `disabledElementIndexes`. A label that reads `(disabled)` also matches.
const DISABLED_TRAIT =
  /\((?:(?:selected|expanded|settable), )*disabled(?:, (?:selected|expanded|settable))*\)/u;

export const isComputerTreeElementDisabled = (
  element: ComputerTreeElement,
  disabledIndexes: ReadonlySet<number> | undefined,
) =>
  disabledIndexes === undefined
    ? DISABLED_TRAIT.test(element.lines[0]!)
    : disabledIndexes.has(element.index);

const withAncestors = (
  elements: ReadonlyArray<ComputerTreeElement>,
  shown: ReadonlySet<ComputerTreeElement>,
) => {
  const keep = new Set<ComputerTreeElement>();
  const path: Array<ComputerTreeElement | undefined> = [];
  for (const element of elements) {
    path.length = Math.min(path.length, element.depth);
    if (shown.has(element)) {
      for (const ancestor of path) if (ancestor) keep.add(ancestor);
      keep.add(element);
    }
    path[element.depth] = element;
  }
  return keep;
};

export interface ComputerTreeSelection {
  readonly text?: string | undefined;
  readonly afterElementIndex?: number | undefined;
  readonly maxElements?: number | undefined;
}

/** Ancestors only say where a match sits; at full length a deep page could show nothing else. */
const MAX_ANCESTOR_LINE_BYTES = 200;

/** The matching elements with their ancestors, so every index stays where the full tree has it. */
export const selectComputerTreeText = (
  treeText: string,
  { text, afterElementIndex, maxElements }: ComputerTreeSelection,
): string => {
  if (text === undefined && afterElementIndex === undefined && maxElements === undefined) {
    return treeText;
  }
  const { header, elements, footer } = parseComputerTreeText(treeText);
  const headerEnd = header.findLastIndex((line) => line !== "") + 1;
  const page = (note: string, body: ReadonlyArray<string>) =>
    [...header.slice(0, headerEnd), "", note, ...body, ...footer].join("\n");
  // Position, not index: on macOS a new element gets a fresh high index wherever it appears.
  const after = elements.findIndex((element) => element.index === afterElementIndex);
  if (afterElementIndex !== undefined && after === -1) {
    return page(
      `Element ${afterElementIndex} is no longer in the tree, so there is no place to continue from. Read it again without afterElementIndex.`,
      [],
    );
  }
  const rest = elements.slice(after + 1);
  const candidates = text === undefined ? rest : computerTreeElementsMatching(rest, text);
  const shown = new Set<ComputerTreeElement>(candidates.slice(0, maxElements));
  const keep = withAncestors(elements, shown);
  // No note starts with a number: that is what marks an element line.
  const where = afterElementIndex === undefined ? "" : ` after element ${afterElementIndex}`;
  const count = `${candidates.length} of ${elements.length}`;
  const first = shown.size < candidates.length ? `, showing the first ${shown.size}` : "";
  const note =
    text === undefined
      ? `Elements${where}: ${count}${first}.`
      : candidates.length === 0
        ? `No elements${where} contain "${text}".`
        : `Elements${where} that contain "${text}": ${count}${first}, shown with their ancestors.`;
  return page(
    note,
    elements.flatMap((element) =>
      !keep.has(element)
        ? []
        : shown.has(element)
          ? element.lines
          : [cutLine(element.lines[0]!, MAX_ANCESTOR_LINE_BYTES + 3 * element.depth)],
    ),
  );
};

export const textBytes = (text: string) => Buffer.byteLength(text, "utf8");

const LINE_CUT = "... [line cut]";

/** UTF-8 needs at most 3 bytes per UTF-16 unit, so the cut line always fits. */
const cutLine = (line: string, maxBytes: number) => {
  if (textBytes(line) <= maxBytes) return line;
  const units = Math.max(0, Math.floor((maxBytes - LINE_CUT.length) / 3));
  return `${line.slice(0, splitsSurrogatePair(line, units) ? units - 1 : units)}${LINE_CUT}`;
};

export interface CappedComputerTree {
  readonly text: string;
  readonly capped: boolean;
  /** Where the next page starts; absent when no element line was shown. */
  readonly lastElementIndex?: number;
}

export const capComputerTreeText = (treeText: string, maxBytes: number): CappedComputerTree => {
  if (textBytes(treeText) <= maxBytes) return { text: treeText, capped: false };
  const { header, elements, footer } = parseComputerTreeText(treeText);
  const maxLineBytes = Math.floor(maxBytes / 4);
  // The footer names the focused element, so a short one outranks the last element lines.
  const footerText = footer.length === 0 ? "" : `\n${footer.join("\n")}`;
  const tail = textBytes(footerText) <= maxLineBytes ? footerText : "";
  const kept: Array<string> = [];
  let used = textBytes(tail);
  let lastElementIndex: number | undefined;
  for (const line of [...header, ...elements.flatMap((element) => element.lines)]) {
    const fitted = cutLine(line, maxLineBytes);
    const cost = textBytes(fitted) + (kept.length === 0 ? 0 : 1);
    if (used + cost > maxBytes) break;
    kept.push(fitted);
    used += cost;
    const match = ELEMENT_LINE.exec(line);
    if (match) lastElementIndex = Number(match[2]);
  }
  return {
    text: `${kept.join("\n")}${tail}`,
    capped: true,
    ...(lastElementIndex === undefined ? {} : { lastElementIndex }),
  };
};
