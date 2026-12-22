// 职责：用属性测试固化草稿历史在编辑器销毁并换 schema 重建后的撤销/重做等价性。
// 边界：使用无视图的 TipTap 编辑器，不覆盖 DOM 与 React 重挂载（见 input.browser.test.tsx）。
// 不变量：对任意编辑序列，恢复不得抛错，且恢复后的撤销/重做时间线与销毁前一致。
import { Editor } from "@tiptap/core";
import { redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { type EditorState, TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import fc from "fast-check";
import { expect, it } from "vite-plus/test";

import {
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "./composerDraftHistory";
import { clearComposerDraftHistory } from "./composerDraftHistoryCache";

function createEditor() {
  const editor = new Editor({
    extensions: [StarterKit.configure({ trailingNode: false })],
    content: { type: "doc", content: [{ type: "paragraph" }] },
  });
  // Headless editors need the plugins installed explicitly because there is no mounted view.
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}

const operations = ["type", "split", "heading", "selectAll", "delete", "undo", "redo"] as const;

function perform(editor: Editor, operation: (typeof operations)[number]) {
  const { state, view } = editor;
  switch (operation) {
    case "type":
      return view.dispatch(state.tr.insertText("x"));
    case "split":
      return state.selection.empty && editor.commands.splitBlock();
    case "heading":
      return editor.commands.toggleHeading({ level: 1 });
    case "selectAll":
      return view.dispatch(
        state.tr.setSelection(
          TextSelection.between(state.doc.resolve(0), state.doc.resolve(state.doc.content.size)),
        ),
      );
    case "delete":
      return editor.commands.deleteSelection();
    case "undo":
      return undo(state, view.dispatch);
    case "redo":
      return redo(state, view.dispatch);
  }
}

function timeline(initial: EditorState, step: typeof undo): string[] {
  const seen = [JSON.stringify(initial.doc)];
  let state = initial;
  while (
    step(state, (tr) => {
      state = state.apply(tr);
    })
  ) {
    const next = JSON.stringify(state.doc);
    // A rebuilt history leaves out steps that change no content.
    if (seen.at(-1) !== next) seen.push(next);
  }
  return seen;
}

it("rebuilds every undo and redo step after the editor that saved them is destroyed", () => {
  let redoneClears = 0;
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...operations), { minLength: 1, maxLength: 24 }),
      (ops) => {
        const saved = createEditor();
        const next = createEditor();
        try {
          for (const operation of ops) perform(saved, operation);
          const state = saved.state;
          fc.pre(undoDepth(state) + redoDepth(state) > 0);
          const undone = timeline(state, undo);
          const redone = timeline(state, redo);
          fc.pre(undone.length + redone.length > 2);
          const { from, to } = state.selection;
          if (
            redoDepth(state) > 0 &&
            from === 1 &&
            to === state.doc.content.size - 1 &&
            to > from
          ) {
            redoneClears += 1;
          }

          saveComposerDraftEditorState("draft", state, "rich");
          saved.destroy();
          const restored = restoreComposerDraftEditorState({
            draftKey: "draft",
            mode: "rich",
            expectedValue: "same",
            serialize: () => "same",
            targetSchema: next.schema,
            targetPlugins: next.extensionManager.plugins,
          });
          expect(restored).not.toBeNull();
          expect(timeline(restored!, undo)).toEqual(undone);
          expect(timeline(restored!, redo)).toEqual(redone);
        } finally {
          clearComposerDraftHistory("draft");
          saved.destroy();
          next.destroy();
        }
      },
    ),
    {
      numRuns: 300,
      seed: 54493,
      examples: [[["type", "selectAll", "delete", "undo", "selectAll"]]],
    },
  );
  expect(redoneClears).toBeGreaterThan(1);
});
