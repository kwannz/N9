// 职责：验证“直接打字即聚焦输入框”的重定向在中日文输入法下的取舍。
// 边界：只覆盖纯判定函数与最小 DOM 桩；真实按键流见 useChatShortcuts.browser.test.tsx。
// 不变量：输入法正在处理的按键（keyCode 229 或 isComposing）永不重定向，其余条件相同的按键仍重定向。
import fc from "fast-check";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";

import { shouldTypeToFocusComposer } from "./composerFocusRedirect";

const IME_KEY_CODE = 229;

beforeEach(() => {
  vi.stubGlobal("Element", vi.fn());
  vi.stubGlobal("document", { querySelector: () => null });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

function keydown(input: { key: string; keyCode: number; isComposing: boolean }): KeyboardEvent {
  return {
    ...input,
    code: "KeyA",
    target: null,
    defaultPrevented: false,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    composedPath: () => [],
  } as unknown as KeyboardEvent;
}

it("redirects a printable key exactly when no input method is handling it", () => {
  const seen = { ime: 0, composing: 0, plain: 0 };
  fc.assert(
    fc.property(
      // Input methods report the Latin key, full-width punctuation or the composed character.
      fc.oneof(
        fc.constantFrom("n", "N", "1", " ", ",", "，", "。", "中", "か", "ㄅ", "한"),
        fc.string({ minLength: 1, maxLength: 1 }),
      ),
      fc.oneof(fc.constant(IME_KEY_CODE), fc.integer({ min: 0, max: 255 })),
      fc.boolean(),
      (key, keyCode, isComposing) => {
        const handledByInputMethod = isComposing || keyCode === IME_KEY_CODE;
        seen[isComposing ? "composing" : handledByInputMethod ? "ime" : "plain"] += 1;
        expect(shouldTypeToFocusComposer(keydown({ key, keyCode, isComposing }))).toBe(
          !handledByInputMethod,
        );
      },
    ),
    { numRuns: 300, seed: 58653 },
  );
  expect(Math.min(seen.ime, seen.composing, seen.plain)).toBeGreaterThan(20);
});

it.each(["Process", "Unidentified", "Dead", "Enter"])(
  "leaves the non-text key %j alone whatever its key code",
  (key) => {
    for (const keyCode of [0, 13, IME_KEY_CODE]) {
      expect(shouldTypeToFocusComposer(keydown({ key, keyCode, isComposing: false }))).toBe(false);
    }
  },
);
