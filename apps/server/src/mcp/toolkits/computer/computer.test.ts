// 职责：computer 工具纯逻辑的属性测试：截图坐标往返、树文本截断与筛选、动作参数校验、失败后的下一步。
// 边界：不建 MCP 服务器；端到端的授权与执行在 mcp/McpComputerToolkit.test.ts。
// 不变量：每条全称断言都带非空见证，避免前提不触发时假绿。
import { expect, it } from "@effect/vitest";
import { ComputerUseErrorCode } from "@n9tools/contracts";
import * as Result from "effect/Result";
import * as fc from "fast-check";

import { planComputerAction } from "./actions.ts";
import {
  insideScreenshot,
  screenshotPointToWindow,
  windowPointToScreenshot,
  windowSizeUnchanged,
} from "./coordinates.ts";
import { computerRecoverySteps } from "./recovery.ts";
import { COMPUTER_ACTIONS } from "./tools.ts";
import {
  capComputerTreeText,
  parseComputerTreeText,
  selectComputerTreeText,
  textBytes,
} from "./treeText.ts";

const frames = fc
  .record({
    windowWidth: fc.integer({ min: 40, max: 5_000 }),
    windowHeight: fc.integer({ min: 40, max: 5_000 }),
    density: fc.constantFrom(1, 1.25, 1.5, 2, 3),
    maxEdge: fc.constantFrom(1092, 1280, 1568, 1600),
    scaleReported: fc.boolean(),
  })
  .map(({ windowWidth, windowHeight, density, maxEdge, scaleReported }) => {
    const scale = Math.min(density, maxEdge / Math.max(windowWidth, windowHeight));
    return {
      width: Math.max(1, Math.round(windowWidth * scale)),
      height: Math.max(1, Math.round(windowHeight * scale)),
      scale: scaleReported ? scale : 0,
      windowWidth,
      windowHeight,
    };
  });
const unit = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });

it("turns every screenshot pixel into a window point and back", () => {
  let downscaled = 0;
  fc.assert(
    fc.property(frames, unit, unit, (frame, atX, atY) => {
      const pixel = { x: Math.floor(atX * frame.width), y: Math.floor(atY * frame.height) };
      expect(insideScreenshot(frame, pixel)).toBe(true);
      const point = screenshotPointToWindow(frame, pixel);
      expect(point.x).toBeGreaterThanOrEqual(0);
      expect(point.x).toBeLessThan(frame.windowWidth);
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThan(frame.windowHeight);
      const back = windowPointToScreenshot(frame, point);
      expect(back.x).toBeCloseTo(pixel.x, 6);
      expect(back.y).toBeCloseTo(pixel.y, 6);
      if (frame.width < frame.windowWidth) downscaled += 1;
    }),
  );
  expect(downscaled).toBeGreaterThan(0);
});

it("treats a window as resized from one point on", () => {
  const frame = { width: 800, height: 600, scale: 1, windowWidth: 800, windowHeight: 600 };
  expect(windowSizeUnchanged(frame, { width: 800.4, height: 600 })).toBe(true);
  expect(windowSizeUnchanged(frame, { width: 801, height: 600 })).toBe(false);
  expect(windowSizeUnchanged(frame, { width: 800, height: 599 })).toBe(false);
});

const labels = fc.oneof(
  { weight: 5, arbitrary: fc.string({ maxLength: 40, unit: "grapheme" }) },
  { weight: 1, arbitrary: fc.string({ minLength: 900, maxLength: 1_500, unit: "grapheme" }) },
);
const trees = fc
  .array(fc.record({ depth: fc.nat({ max: 5 }), label: labels }), { minLength: 1, maxLength: 120 })
  .map((elements) =>
    [
      "App=com.example.app (pid 7)",
      "",
      ...elements.map(
        ({ depth, label }, index) =>
          `${"\t".repeat(depth)}${index} button ${label.replaceAll(/[\n\r\t]/gu, " ")}`,
      ),
      "",
      "The focused UI element is 0 button.",
    ].join("\n"),
  );

it("keeps a cut tree inside its budget, in whole lines, and names where to go on", () => {
  let capped = 0;
  fc.assert(
    fc.property(trees, fc.integer({ min: 1_000, max: 6_000 }), (tree, budget) => {
      const result = capComputerTreeText(tree, budget);
      expect(textBytes(result.text)).toBeLessThanOrEqual(budget);
      if (!result.capped) {
        expect(result.text).toBe(tree);
        return;
      }
      capped += 1;
      const lines = new Set(tree.split("\n"));
      for (const line of result.text.split("\n")) {
        expect(lines.has(line) || line.endsWith("... [line cut]")).toBe(true);
      }
      // Reading on from the cut reaches every element that was left out.
      const all = parseComputerTreeText(tree).elements.map((element) => element.index);
      const next = parseComputerTreeText(
        selectComputerTreeText(tree, { afterElementIndex: result.lastElementIndex ?? -1 }),
      ).elements.map((element) => element.index);
      const shown = parseComputerTreeText(result.text).elements.map((element) => element.index);
      expect([...new Set([...shown, ...next])].toSorted((a, b) => a - b)).toEqual(all);
    }),
  );
  expect(capped).toBeGreaterThan(0);
});

it("filters by text, keeps ancestors, and does not match an element's own index", () => {
  const tree = [
    "App=x",
    "",
    "0 window Main",
    "\t1 group",
    "\t\t12 button Save",
    "\t2 button Close",
  ];
  const read = (text: string) =>
    parseComputerTreeText(selectComputerTreeText(tree.join("\n"), { text })).elements.map(
      (element) => element.index,
    );
  expect(read("SAVE")).toEqual([0, 1, 12]);
  expect(read("12")).toEqual([]);
});

const problem = (input: { readonly action: (typeof COMPUTER_ACTIONS)[number] } & object) => {
  if (input.action === "launch") throw new Error("launch has no plan");
  const plan = planComputerAction(input.action, { app: "Notes", ...input });
  return Result.isFailure(plan) ? plan.failure : undefined;
};

it.each([
  [{ action: "click" as const }, "click is missing elementIndex (or x and y)."],
  [{ action: "click" as const, x: 4 }, "click is missing y."],
  [
    { action: "click" as const, elementIndex: 1, x: 4, y: 5 },
    "click takes elementIndex or x and y, not both.",
  ],
  [{ action: "type" as const }, "type is missing text."],
  [{ action: "set_value" as const }, "set_value is missing elementIndex and text."],
  [{ action: "press_key" as const }, "press_key is missing key."],
  [
    { action: "press_key" as const, key: "cmd+s" },
    "press_key takes one key. Use hotkey for a combination.",
  ],
  [
    { action: "hotkey" as const, key: "s" },
    "hotkey needs a modifier and a key, such as cmd+s. Use press_key for one key.",
  ],
  [{ action: "scroll" as const, elementIndex: 3 }, "scroll is missing direction."],
  [{ action: "drag" as const, x: 1, y: 2 }, "drag is missing toElementIndex (or toX and toY)."],
  [
    { action: "secondary_action" as const, elementIndex: 3 },
    "secondary_action is missing secondaryAction.",
  ],
  [
    { action: "paste" as const, text: "a", elementIndex: 3 },
    "paste does not take elementIndex. It pastes at the focus, so click the field first.",
  ],
])("answers %j with the field at fault", (input, message) => {
  expect(problem(input)).toBe(message);
});

it.each([
  { action: "press_key" as const, key: "+" },
  { action: "hotkey" as const, key: "cmd++" },
  { action: "set_value" as const, elementIndex: 0, text: "" },
  { action: "drag" as const, x: 0, y: 0, toX: 1, toY: 1 },
])("accepts %j", (input) => {
  expect(problem(input)).toBeUndefined();
});

it("gives every failure a next step that uses only N9's tools", () => {
  for (const code of ComputerUseErrorCode.literals) {
    const steps = computerRecoverySteps(code, "message").join(" ");
    expect(steps).not.toBe("");
    expect(steps).not.toMatch(/orca|--|restore.?window/iu);
  }
});
