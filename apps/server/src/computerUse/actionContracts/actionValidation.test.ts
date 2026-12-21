// 职责：用属性测试固化按键解析、系统快捷键拦截与动作参数校验的全称规约。
// 边界：只测纯函数，不涉及任何 provider 或桌面。
// 不变量：每条“被接受即合法”的断言都配有非空 witness，防止前提从不成立造成假绿。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import type { ComputerActionMethod } from "../protocol.ts";
import { validateActionParams } from "./actionValidation.ts";
import { hotkeyProblem, pressKeyProblem, splitKeySpec } from "./keySpec.ts";

const padding = fc.stringMatching(/^[ \t]{0,3}$/);
const modifier = fc.constantFrom("Cmd", "ctrl", "ALT", "shift", "CmdOrCtrl", "option");
const key = fc.constantFrom("a", "Return", "F5", "+", "-", "é", "Page_Down");

describe("key specs", () => {
  it("reads any padded chord back as its parts", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(padding, modifier, padding), { minLength: 1, maxLength: 4 }),
        fc.tuple(padding, key, padding),
        (modifiers, [before, main, after]) => {
          const spec = [...modifiers.map((part) => part.join("")), `${before}${main}${after}`].join(
            "+",
          );
          expect(splitKeySpec(spec)).toEqual([...modifiers.map(([, name]) => name), main]);
          expect(hotkeyProblem(spec)).toBeNull();
          expect(pressKeyProblem(spec)).not.toBeNull();
          expect(pressKeyProblem(`${before}${main}${after}`)).toBeNull();
        },
      ),
    );
  });

  it("refuses characters the native helpers would read differently, wherever they are", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("cmd+q", "ctrl+shift+esc", "XF86PowerOff", "Return"),
        fc.constantFrom("\u0085", "\u00a0", "\u200b", "\u2028", "\u0000", "\ufeff"),
        fc.nat(20),
        (spec, hidden, position) => {
          const at = position % (spec.length + 1);
          const padded = `${spec.slice(0, at)}${hidden}${spec.slice(at)}`;
          expect(hotkeyProblem(padded)).not.toBeNull();
          expect(pressKeyProblem(padded)).not.toBeNull();
        },
      ),
    );
  });

  it.each(["", "  ", "++", "+++", "cmd+", "+a", "cmd++a", "cmd+a+", "a+b", "cmd+shift"])(
    "refuses the malformed hotkey %j",
    (spec) => {
      expect(hotkeyProblem(spec)).not.toBeNull();
    },
  );
});

describe("blocked system shortcuts", () => {
  const blocked = [
    { platform: "darwin", modifiers: ["cmd"], key: "q" },
    { platform: "darwin", modifiers: ["command", "option"], key: "esc" },
    { platform: "darwin", modifiers: ["meta", "shift"], key: "delete" },
    { platform: "win32", modifiers: ["alt"], key: "F4" },
    { platform: "win32", modifiers: ["super"], key: "l" },
    { platform: "win32", modifiers: ["ctrl", "shift"], key: "Escape" },
    { platform: "linux", modifiers: ["control"], key: "q" },
    { platform: "linux", modifiers: ["ctrl", "meta"], key: "Delete" },
    { platform: "linux", modifiers: ["ctrl", "alt"], key: "l1" },
    { platform: "linux", modifiers: ["ctrl"], key: "XF86PowerOff" },
    { platform: "linux", modifiers: ["shift"], key: "0x1008ff2a" },
  ] as const;

  it("stay blocked under any order, casing, padding and extra modifiers", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...blocked).chain((combo) =>
          fc.record({
            combo: fc.constant(combo),
            modifiers: fc.subarray(["shift", "alt"]).chain((extra) =>
              fc.shuffledSubarray([...combo.modifiers, ...extra], {
                minLength: combo.modifiers.length + extra.length,
              }),
            ),
            uppercase: fc.boolean(),
            pad: padding,
          }),
        ),
        ({ combo, modifiers, uppercase, pad }) => {
          const spec = [...modifiers, combo.key].map((part) => `${pad}${part}${pad}`).join("+");
          const params = { app: "Notes", key: uppercase ? spec.toUpperCase() : spec };
          expect(validateActionParams("hotkey", params, combo.platform)?.code).toBe(
            "system_shortcut_blocked",
          );
          expect(
            validateActionParams(
              "hotkey",
              { ...params, allowSystemShortcut: true },
              combo.platform,
            ),
          ).toBeNull();
        },
      ),
    );
  });

  it("blocks power keys sent on their own and leaves ordinary shortcuts alone", () => {
    const press = (name: string) =>
      validateActionParams("pressKey", { app: "Notes", key: name }, "linux")?.code;
    expect(press("XF86PowerOff")).toBe("system_shortcut_blocked");
    expect(press("Return")).toBeUndefined();
    expect(validateActionParams("hotkey", { app: "Notes", key: "cmd+s" }, "darwin")).toBeNull();
  });
});

describe("action parameters", () => {
  const index = fc.nat();
  const number = fc.double({ noNaN: true, noDefaultInfinity: true });
  const valid: Record<ComputerActionMethod, fc.Arbitrary<object>> = {
    click: fc.oneof(
      fc.record({ elementIndex: index, clickCount: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ x: number, y: number, mouseButton: fc.constantFrom("left", "right") }),
    ),
    performSecondaryAction: fc.record({ elementIndex: index, action: fc.constant("AXShowMenu") }),
    scroll: fc.record({ elementIndex: index, direction: fc.constantFrom("up", "left") }),
    drag: fc.oneof(
      fc.record({ fromElementIndex: index, toElementIndex: index }),
      fc.record({ fromX: number, fromY: number, toX: number, toY: number }),
    ),
    typeText: fc.record({ text: fc.string({ minLength: 1 }) }),
    pressKey: fc.record({ key }),
    hotkey: fc.record({ key: fc.constant("cmd+s") }),
    pasteText: fc.record({ text: fc.string({ minLength: 1 }) }),
    setValue: fc.record({ elementIndex: index, value: fc.string() }),
  };
  const methods = Object.keys(valid) as Array<ComputerActionMethod>;

  it.each(methods)("accepts every well-formed %s, and only with an app", (method) => {
    fc.assert(
      fc.property(valid[method], (params) => {
        expect(validateActionParams(method, { app: "Notes", ...params }, "darwin")).toBeNull();
        expect(validateActionParams(method, { app: "", ...params }, "darwin")?.code).toBe(
          "invalid_argument",
        );
        expect(
          validateActionParams(
            method,
            { app: "Notes", windowId: 1, windowIndex: 0, ...params },
            "darwin",
          )?.code,
        ).toBe("invalid_argument");
      }),
    );
  });

  it("accepts a target only when it names one element or one finite point", () => {
    const value = fc.oneof(
      { weight: 3, arbitrary: fc.constant(undefined) },
      { weight: 3, arbitrary: fc.nat(500) },
      fc.constantFrom(-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY),
    );
    let accepted = 0;
    fc.assert(
      fc.property(
        fc.constantFrom("click" as const, "scroll" as const),
        value,
        value,
        value,
        (method, elementIndex, x, y) => {
          const params = {
            app: "Notes",
            direction: "down" as const,
            ...(elementIndex === undefined ? {} : { elementIndex }),
            ...(x === undefined ? {} : { x }),
            ...(y === undefined ? {} : { y }),
          };
          const isElement =
            Number.isSafeInteger(elementIndex) &&
            Number(elementIndex) >= 0 &&
            x === undefined &&
            y === undefined;
          const isPoint = elementIndex === undefined && Number.isFinite(x) && Number.isFinite(y);
          const problem = validateActionParams(method, params, "darwin");
          expect(problem === null).toBe(isElement || isPoint);
          if (problem === null) accepted += 1;
        },
      ),
      { numRuns: 500 },
    );
    expect(accepted).toBeGreaterThan(0);
  });
});
