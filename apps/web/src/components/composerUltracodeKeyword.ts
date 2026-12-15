// 职责：在网页输入框里高亮独立的 `ultracode:`，点击高亮即从草稿移除该词。
// 边界：只读 ProseMirror 文档并派发删除事务；许可与设置判定不在这里。
// 不变量：代码标记、代码块与纯文本里的反引号/围栏码中的同词不高亮；内联 atom 芯片永远不被删除。

import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  ultracodeKeywordRanges,
  ultracodeKeywordRangesInRuns,
  type UltracodeTextRun,
} from "@n9tools/shared/ultracodeKeyword";

import { readAtomSource } from "../composer-rich-text-doc";

interface DocRun extends UltracodeTextRun {
  readonly from: number;
  /** A synthetic newline standing for a block or hard-break boundary; `from` is unused. */
  readonly separator?: true;
  /** An inline atom chip: one document position, but its serialized source for boundary checks. */
  readonly atom?: true;
}

export interface ComposerUltracodeKeywordConfig {
  readonly enabled: boolean;
  readonly title: string;
  /** Plain-text editor: raw backticks and fences are literal text, so apply Markdown masking. */
  readonly markdownText?: boolean;
}

/** A chip is one position but never whitespace, so it cannot make a keyword look standalone. */
const ATOM_PLACEHOLDER = "\uFFFC";

/** 把文档切成文本段并记录每段的起点；代码标记与代码块整体标记为 code。 */
function collectDocRuns(doc: ProseMirrorNode): DocRun[] {
  const runs: DocRun[] = [];
  // Block boundaries are message line breaks: the server sees them as "\n", so a keyword that
  // starts a paragraph must be tested against a newline rather than the previous block's text.
  const pushSeparator = () => {
    runs.push({ text: "\n", code: false, from: 0, separator: true });
  };
  const visit = (node: ProseMirrorNode, from: number, inCode: boolean) => {
    if (node.isText) {
      const markedCode = node.marks.some(
        (mark) => mark.type.spec.code === true || mark.type.name === "code",
      );
      runs.push({ text: node.text ?? "", code: inCode || markedCode, from });
      return;
    }
    if (node.type.name === "hardBreak") {
      pushSeparator();
      return;
    }
    if (node.isAtom && node.isInline) {
      // Serialized text keeps `@name`/`$skill`/citations glued to a following keyword, exactly as
      // the sent message will be; the range mapper below never addresses inside the chip.
      const source = readAtomSource(node);
      runs.push({
        text: source.length === 0 ? ATOM_PLACEHOLDER : source,
        code: inCode,
        from,
        atom: true,
      });
      return;
    }
    const code = inCode || node.type.spec.code === true;
    let first = true;
    node.forEach((child, offset) => {
      if (!first && child.isBlock) pushSeparator();
      first = false;
      visit(child, from + 1 + offset, code);
    });
  };
  // The document's children start at offset 0; every other node's content starts one past it.
  let first = true;
  doc.forEach((child, offset) => {
    if (!first) pushSeparator();
    first = false;
    visit(child, offset, false);
  });
  return runs;
}

/** 合并文本里的偏移映射回文档位置；关键词可能跨过样式边界被切成多个节点。 */
function runEnd(run: DocRun): number {
  return run.atom === true ? run.from + 1 : run.from + run.text.length;
}

function docPositionAt(runs: ReadonlyArray<DocRun>, offset: number): number {
  const fallback = () => {
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const run = runs[index]!;
      if (run.separator !== true) return runEnd(run);
    }
    return 0;
  };
  let consumed = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]!;
    const length = run.text.length;
    if (run.atom === true) {
      // An offset inside the chip's serialized source belongs to the chip position: a keyword
      // range can then never start or end inside it, and a delete can never swallow the chip.
      if (offset < consumed + length) return run.from;
      consumed += length;
      continue;
    }
    if (run.separator === true) {
      // An offset on a boundary belongs to the text that follows it, never to the block tokens
      // around it; mapping it inside the previous block would make a delete join paragraphs.
      if (offset <= consumed + length) {
        for (let next = index + 1; next < runs.length; next += 1) {
          const candidate = runs[next]!;
          if (candidate.separator !== true) return candidate.from;
        }
        return fallback();
      }
      consumed += length;
      continue;
    }
    if (offset <= consumed + length) return run.from + (offset - consumed);
    consumed += length;
  }
  return fallback();
}

function buildDecorations(
  doc: ProseMirrorNode,
  title: string,
  markdownText: boolean,
): DecorationSet {
  const runs = collectDocRuns(doc);
  // A plain-text editor keeps backticks and fences as literal characters, so the same Markdown
  // masking the sent text gets must run over the joined text before mapping back into the doc.
  const ranges = markdownText
    ? ultracodeKeywordRanges(runs.map((run) => run.text).join(""))
    : ultracodeKeywordRangesInRuns(runs);
  if (ranges.length === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  for (const range of ranges) {
    const from = docPositionAt(runs, range.start);
    const to = docPositionAt(runs, range.end);
    if (to <= from) continue;
    decorations.push(
      Decoration.inline(from, to, {
        class: "composer-ultracode-keyword",
        "data-ultracode-keyword": "true",
        "data-ultracode-from": String(from),
        "data-ultracode-to": String(to),
        title,
      }),
    );
  }
  return DecorationSet.create(doc, decorations);
}

/** 点击高亮时删除整个关键词；事务通过编辑器正常的 onChange 链路回到草稿状态。 */
function deleteKeywordAt(view: EditorView, from: number, to: number): boolean {
  const size = view.state.doc.content.size;
  if (from < 0 || to > size || to <= from) return false;
  view.dispatch(view.state.tr.delete(from, to).scrollIntoView());
  return true;
}

/**
 * 装饰从当前文档与配置派生：文档或开关/文案变了才重建，其余渲染直接复用上一次结果。
 * 这样设置异步加载完成时无需额外事务，也不会在选区变化时重算。
 */
export function composerUltracodeKeyword(options: {
  readonly getConfig: () => ComposerUltracodeKeywordConfig;
}): Extension {
  return Extension.create({
    name: "composerUltracodeKeyword",
    addProseMirrorPlugins() {
      let renderedDoc: ProseMirrorNode | null = null;
      let renderedSignature = "";
      let decorations = DecorationSet.empty;

      return [
        new Plugin({
          props: {
            decorations(state) {
              const config = options.getConfig();
              const signature = config.enabled
                ? `1\u0000${config.markdownText === true ? "md" : "rich"}\u0000${config.title}`
                : "0";
              if (state.doc !== renderedDoc || signature !== renderedSignature) {
                renderedDoc = state.doc;
                renderedSignature = signature;
                decorations = config.enabled
                  ? buildDecorations(state.doc, config.title, config.markdownText === true)
                  : DecorationSet.empty;
              }
              return decorations;
            },
            handleClick(view, _pos, event) {
              if (!options.getConfig().enabled) return false;
              const target = event.target;
              if (!(target instanceof Element)) return false;
              const highlight = target.closest<HTMLElement>("[data-ultracode-keyword]");
              if (highlight === null) return false;
              const from = Number(highlight.dataset.ultracodeFrom);
              const to = Number(highlight.dataset.ultracodeTo);
              if (!Number.isInteger(from) || !Number.isInteger(to)) return false;
              if (!deleteKeywordAt(view, from, to)) return false;
              event.preventDefault();
              return true;
            },
          },
        }),
      ];
    },
  });
}

/** 供测试：文档扫描与高亮范围不依赖编辑器实例。 */
export const composerUltracodeKeywordRanges = (
  doc: ProseMirrorNode,
  markdownText = false,
): ReadonlyArray<{ readonly from: number; readonly to: number }> => {
  const runs = collectDocRuns(doc);
  const ranges = markdownText
    ? ultracodeKeywordRanges(runs.map((run) => run.text).join(""))
    : ultracodeKeywordRangesInRuns(runs);
  return ranges.flatMap((range) => {
    const from = docPositionAt(runs, range.start);
    const to = docPositionAt(runs, range.end);
    return to <= from ? [] : [{ from, to }];
  });
};
