// 职责：从已解析的块 HAST 中提取标题/HTML 锚点事实，并按整篇顺序复算标题 id 覆盖表。
// 边界：只处理流式分块渲染的文档级标题 id 去重；Markdown 解析与 DOM 渲染仍在 ChatMarkdown。
// 不变量：标题 id 生成必须与 rehypeHeadingIds 的 taken/nextSuffix 规则一致，跨块重复 slug 与原始 id 冲突均稳定去重。
import type { Element, Root, RootContent } from "hast";

import { hastPlainTextDeep } from "./markdownHast.logic";
import { githubHeadingSlug, normalizeMarkdownFragmentId } from "./markdownFragments";

const HEADING_TAG = /^h[1-6]$/;
const SANITIZED_FRAGMENT_PREFIX = "user-content-";

export interface BlockHeadingEntry {
  readonly oldId: string;
  readonly slug: string;
}

export interface BlockHeadingInfo {
  readonly authoredIds: ReadonlyArray<string>;
  readonly headings: ReadonlyArray<BlockHeadingEntry>;
}

export interface HeadingIdState {
  readonly taken: Set<string>;
  readonly generatedIds: Set<string>;
  readonly nextSuffix: Map<string, number>;
}

export interface BlockHeadingAssignment {
  /** Maps a block's locally generated heading id to its document-wide id. */
  readonly overrides: ReadonlyMap<string, string>;
  readonly signature: string;
}

/** Collects every id a block tree renders before rehypeHeadingIds regenerates Markdown headings. */
export function inspectMarkdownBlockHeadings(tree: Root): BlockHeadingInfo {
  const authoredIds: string[] = [];
  const headings: BlockHeadingEntry[] = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const id = typeof child.properties.id === "string" ? child.properties.id : undefined;
      if (HEADING_TAG.test(child.tagName) && id !== undefined) {
        const slug = githubHeadingSlug(hastPlainTextDeep(child));
        const normalized = normalizeMarkdownFragmentId(id);
        const derived =
          slug !== "" &&
          (normalized === slug ||
            (normalized.startsWith(`${slug}-`) && /^\d+$/.test(normalized.slice(slug.length + 1))));
        if (derived) headings.push({ oldId: id, slug });
        else authoredIds.push(id);
      } else if (id !== undefined) {
        authoredIds.push(id);
      }
      visit(child);
    }
  };
  visit(tree);
  return { authoredIds, headings };
}

export function createHeadingIdState(authoredIds: Iterable<string>): HeadingIdState {
  const taken = new Set<string>(authoredIds);
  return { taken, generatedIds: new Set(), nextSuffix: new Map() };
}

export function cloneHeadingIdState(state: HeadingIdState): HeadingIdState {
  return {
    taken: new Set(state.taken),
    generatedIds: new Set(state.generatedIds),
    nextSuffix: new Map(state.nextSuffix),
  };
}

/** Assigns one block's headings in order; mutates `state`, matching rehypeHeadingIds. */
export function assignBlockHeadingIds(
  state: HeadingIdState,
  info: BlockHeadingInfo,
): BlockHeadingAssignment {
  let overrides: Map<string, string> | null = null;
  let signature = "";
  for (const { oldId, slug } of info.headings) {
    let count = state.nextSuffix.get(slug) ?? 0;
    let id = `${SANITIZED_FRAGMENT_PREFIX}${slug}`;
    while (state.taken.has(id)) {
      count += 1;
      id = `${SANITIZED_FRAGMENT_PREFIX}${slug}-${count}`;
    }
    state.nextSuffix.set(slug, count);
    state.taken.add(id);
    state.generatedIds.add(id);
    if (id !== oldId) {
      if (overrides === null) {
        overrides = new Map();
        signature = "";
      }
      overrides.set(oldId, id);
      signature += `${signature === "" ? "" : "\u0000"}${oldId}>${id}`;
    }
  }
  return { overrides: overrides ?? EMPTY_OVERRIDES, signature };
}

const EMPTY_OVERRIDES: ReadonlyMap<string, string> = new Map();

export interface HeadingAssignmentSnapshot {
  readonly state: HeadingIdState;
  readonly assignments: ReadonlyArray<BlockHeadingAssignment>;
}

/** Recomputes document-wide heading assignments for a complete list of blocks (tests and fallbacks). */
export function assignHeadingIdsForBlocks(
  blocks: ReadonlyArray<BlockHeadingInfo>,
): HeadingAssignmentSnapshot {
  const authored = new Set<string>();
  for (const block of blocks) for (const id of block.authoredIds) authored.add(id);
  const state = createHeadingIdState(authored);
  const assignments = blocks.map((block) => assignBlockHeadingIds(state, block));
  return { state, assignments };
}

function mapElement(node: Element, overrides: ReadonlyMap<string, string>): Element {
  let children: Element["children"] | null = null;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    const next = child.type === "element" ? mapElement(child, overrides) : child;
    if (next !== child) {
      children ??= node.children.slice();
      children[index] = next;
    }
  }
  const oldId = typeof node.properties.id === "string" ? node.properties.id : undefined;
  const nextId = oldId === undefined ? undefined : overrides.get(oldId);
  if (nextId === undefined && children === null) return node;
  return {
    ...node,
    properties: nextId === undefined ? node.properties : { ...node.properties, id: nextId },
    children: children ?? node.children,
  };
}

/** Returns a structurally shared tree with block heading id overrides applied (for tests). */
export function applyHeadingIdOverrides(tree: Root, overrides: ReadonlyMap<string, string>): Root {
  if (overrides.size === 0) return tree;
  let children: Root["children"] | null = null;
  for (let index = 0; index < tree.children.length; index += 1) {
    const child = tree.children[index]!;
    const next: RootContent = child.type === "element" ? mapElement(child, overrides) : child;
    if (next !== child) {
      children ??= tree.children.slice();
      children[index] = next;
    }
  }
  return children === null ? tree : { ...tree, children };
}
