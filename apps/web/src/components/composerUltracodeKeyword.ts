// 职责：在网页富文本输入框里高亮独立的 `ultracode:`，点击高亮即从草稿移除该词。
// 边界：只读 ProseMirror 文档并派发删除事务；许可与设置判定不在这里。
// 不变量：代码标记与代码块里的同词不高亮；装饰只在文档或设置变化时重建，不做持续动画或计时重绘。

import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  ultracodeKeywordRangesInRuns,
  type UltracodeTextRun,
} from "@t4tools/shared/ultracodeKeyword";

interface DocRun extends UltracodeTextRun {
  readonly from: number;
}

export interface ComposerUltracodeKeywordConfig {
  readonly enabled: boolean;
  readonly title: string;
}

/** 把文档切成文本段并记录每段的起点；代码标记与代码块整体标记为 code。 */
function collectDocRuns(doc: ProseMirrorNode): DocRun[] {
  const runs: DocRun[] = [];
  const visit = (node: ProseMirrorNode, from: number, inCode: boolean) => {
    if (node.isText) {
      const markedCode = node.marks.some(
        (mark) => mark.type.spec.code === true || mark.type.name === "code",
      );
      runs.push({ text: node.text ?? "", code: inCode || markedCode, from });
      return;
    }
    const code = inCode || node.type.spec.code === true;
    node.forEach((child, offset) => visit(child, from + 1 + offset, code));
  };
  // The document's children start at offset 0; every other node's content starts one past it.
  doc.forEach((child, offset) => visit(child, offset, false));
  return runs;
}

/** 合并文本里的偏移映射回文档位置；关键词可能跨过样式边界被切成多个节点。 */
function docPositionAt(runs: ReadonlyArray<DocRun>, offset: number): number {
  let consumed = 0;
  for (const run of runs) {
    const length = run.text.length;
    if (offset <= consumed + length) return run.from + (offset - consumed);
    consumed += length;
  }
  const last = runs[runs.length - 1];
  return last === undefined ? 0 : last.from + last.text.length;
}

function buildDecorations(doc: ProseMirrorNode, title: string): DecorationSet {
  const runs = collectDocRuns(doc);
  const ranges = ultracodeKeywordRangesInRuns(runs);
  if (ranges.length === 0) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    ranges.map((range) => {
      const from = docPositionAt(runs, range.start);
      const to = docPositionAt(runs, range.end);
      return Decoration.inline(from, to, {
        class: "composer-ultracode-keyword",
        "data-ultracode-keyword": "true",
        "data-ultracode-from": String(from),
        "data-ultracode-to": String(to),
        title,
      });
    }),
  );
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
              const signature = config.enabled ? `1\u0000${config.title}` : "0";
              if (state.doc !== renderedDoc || signature !== renderedSignature) {
                renderedDoc = state.doc;
                renderedSignature = signature;
                decorations = config.enabled
                  ? buildDecorations(state.doc, config.title)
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
): ReadonlyArray<{ readonly from: number; readonly to: number }> => {
  const runs = collectDocRuns(doc);
  return ultracodeKeywordRangesInRuns(runs).map((range) => ({
    from: docPositionAt(runs, range.start),
    to: docPositionAt(runs, range.end),
  }));
};
