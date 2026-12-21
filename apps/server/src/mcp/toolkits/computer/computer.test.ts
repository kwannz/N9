// 职责：computer 工具纯逻辑的属性测试：截图坐标往返、树文本截断与筛选、动作参数校验、失败后的下一步。
// 边界：不建 MCP 服务器；端到端的授权与执行在 mcp/McpComputerToolkit.test.ts。
// 不变量：每条全称断言都带非空见证，避免前提不触发时假绿。
import { expect, it } from "@effect/vitest";
import { ComputerUseError, ComputerUseErrorCode, ThreadId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Result from "effect/Result";
import * as fc from "fast-check";

import { launchProblem, planComputerAction } from "./actions.ts";
import { insideScreenshot, screenshotPointToWindow, windowSizeUnchanged } from "./coordinates.ts";
import { describeAction } from "./format.ts";
import { computerGuide } from "./guide.ts";
import { computerFailure, computerRecoverySteps, fromComputerUseError } from "./recovery.ts";
import { COMPUTER_ACTIONS } from "./tools.ts";
import {
  capComputerTreeText,
  parseComputerTreeText,
  selectComputerTreeText,
  textBytes,
} from "./treeText.ts";
import { makeWindowRecords } from "./windowRecords.ts";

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

it("turns every screenshot pixel into the window point it shows", () => {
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
      const scale = frame.scale || frame.width / frame.windowWidth;
      expect(point.x * scale).toBeCloseTo(pixel.x, 6);
      expect(point.y * (frame.scale || frame.height / frame.windowHeight)).toBeCloseTo(pixel.y, 6);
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
// macOS keeps an element's index and gives a new one the next free number, wherever it appears.
const trees = fc
  .uniqueArray(
    fc.record({
      index: fc.nat({ max: 9_999 }),
      depth: fc.nat({ max: 5 }),
      label: labels,
    }),
    { minLength: 1, maxLength: 120, selector: ({ index }) => index },
  )
  .map((elements) =>
    [
      "App=com.example.app (pid 7)",
      "",
      ...elements.map(
        ({ index, depth, label }) =>
          `${"\t".repeat(depth)}${index} button ${label.replaceAll(/[\n\r\t]/gu, " ")}`,
      ),
      "",
      `The focused UI element is ${elements[0]!.index} button.`,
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
    }),
  );
  expect(capped).toBeGreaterThan(0);
});

it("reaches every element by following the cut note, whatever order the indexes are in", () => {
  let paged = 0;
  let outOfOrder = 0;
  fc.assert(
    fc.property(trees, (tree) => {
      const all = parseComputerTreeText(tree).elements.map(({ index }) => index);
      const seen = new Set<number>();
      let page = capComputerTreeText(tree, 4_000);
      for (let reads = 0; ; reads += 1) {
        expect(reads).toBeLessThanOrEqual(all.length);
        for (const { index } of parseComputerTreeText(page.text).elements) seen.add(index);
        if (!page.capped) break;
        paged += 1;
        page = capComputerTreeText(
          selectComputerTreeText(tree, { afterElementIndex: page.lastElementIndex }),
          4_000,
        );
      }
      expect([...seen].toSorted((a, b) => a - b)).toEqual(all.toSorted((a, b) => a - b));
      if (all.some((index, at) => at > 0 && index < all[at - 1]!)) outOfOrder += 1;
    }),
  );
  expect(paged).toBeGreaterThan(0);
  expect(outOfOrder).toBeGreaterThan(0);
});

it("says when the element to continue after is gone, and stops at maxElements", () => {
  const tree = ["App=x", "", "7 window Main", "\t900 row New", "\t8 row Old", "\t9 row Older"];
  const read = (selection: Parameters<typeof selectComputerTreeText>[1]) =>
    selectComputerTreeText(tree.join("\n"), selection);
  expect(read({ afterElementIndex: 5 })).toContain("Element 5 is no longer in the tree");
  expect(read({ afterElementIndex: 900, maxElements: 1 })).toContain(
    "Elements after element 900: 2 of 4, showing the first 1.\n7 window Main\n\t8 row Old",
  );
  expect(read({ text: "row", maxElements: 2 })).not.toContain("Older");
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

it("prints a scroll that moved as two different numbers, and skips broken ones", () => {
  const scrolled = (before: number, after: number) =>
    describeAction("scroll", {
      path: "accessibility",
      scrollPosition: { axis: "vertical", before, after },
    });
  expect(scrolled(0.1, 0.1 + 0.2)).toContain("position 0.1 -> 0.3.");
  expect(scrolled(0.123_456, 0.123_457)).toContain("position 0.123456 -> 0.123457.");
  expect(scrolled(Number.NaN, 1)).not.toContain("position");
});

it("finds by index only the window last read by that index, whether or not the helper reports it", () => {
  const thread = ThreadId.make("thread-records");
  const reads = fc.array(
    fc.record({
      id: fc.integer({ min: 1, max: 4 }),
      index: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      reported: fc.boolean(),
    }),
    { maxLength: 20 },
  );
  let moved = 0;
  fc.assert(
    fc.property(reads, (sequence) => {
      const records = makeWindowRecords();
      const byIndex = new Map<number, number>();
      for (const [step, { id, index, reported }] of sequence.entries()) {
        records.remember(
          thread,
          "Notes",
          {
            id: `snapshot-${step}`,
            app: { name: "Notes", bundleId: null, pid: 7 },
            window: {
              id,
              title: "",
              width: 1,
              height: 1,
              index: reported && index !== undefined ? index : null,
            },
            coordinateSpace: "window",
            treeText: "",
            elementCount: 0,
            focusedElementId: null,
          },
          { fullTree: true, windowIndex: index },
        );
        if (index === undefined) continue;
        if (byIndex.has(index) && byIndex.get(index) !== id) moved += 1;
        for (const [old, holder] of byIndex) if (holder === id) byIndex.delete(old);
        byIndex.set(index, id);
      }
      for (const windowIndex of [0, 1, 2]) {
        expect(records.find(thread, { app: "Notes", windowIndex })?.windowId).toBe(
          byIndex.get(windowIndex),
        );
      }
    }),
  );
  expect(moved).toBeGreaterThan(0);
});

const problem = (input: { readonly action: (typeof COMPUTER_ACTIONS)[number] } & object) => {
  if (input.action === "launch") return launchProblem({ app: "Notes", ...input, action: "launch" });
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
  [{ action: "click" as const, elementIndex: 1, activate: true }, "click does not take activate."],
  [{ action: "click" as const, elementIndex: 1, clickCount: 0 }, "clickCount must be 1 or more."],
  [
    { action: "type" as const, text: "a", allowSystemShortcut: true },
    "type does not take allowSystemShortcut.",
  ],
  [
    { action: "launch" as const, text: "a", windowId: 4 },
    "launch does not take text and windowId.",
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
  { action: "click" as const, elementIndex: 1, clickCount: 4 },
  { action: "hotkey" as const, key: "cmd++" },
  { action: "set_value" as const, elementIndex: 0, text: "" },
  { action: "drag" as const, x: 0, y: 0, toX: 1, toY: 1 },
  { action: "launch" as const, activate: true },
])("accepts %j", (input) => {
  expect(problem(input)).toBeUndefined();
});

it("gives every failure a next step that uses only N9's tools", () => {
  for (const code of ComputerUseErrorCode.literals) {
    const steps = computerRecoverySteps(code, "message").join(" ");
    expect(steps).not.toBe("");
    expect(steps).not.toMatch(/orca|--/iu);
  }
});

it("shows the agent what the app showed, and keeps it out of what a failed span records", () => {
  const failure = fromComputerUseError(
    new ComputerUseError({
      code: "verification_failed",
      reason: "The element does not read back as requested.",
      screenText: 'The element reads "card 4111".',
    }),
  );
  expect(failure.agentText).toContain('requested. The element reads "card 4111".\nNext steps:');
  const recorded = [failure, computerFailure("wait_timeout", 'No element contains "card 4111".')];
  for (const error of recorded) {
    expect(Cause.pretty(Cause.fail(error))).toContain(error.code);
    expect(Cause.pretty(Cause.fail(error))).not.toContain("4111");
  }
});

it("leaves an app's own text alone, even where it looks like a command", () => {
  const reason = "element 4 is covered by button 'setValue' in noScreenshot Pro";
  expect(
    fromComputerUseError(new ComputerUseError({ code: "element_not_clickable", reason })).reason,
  ).toBe(reason);
});

// The helper's own messages, which decide between the steps.
const FAILURES = [
  "message",
  "Accessibility permission is missing",
  "it may still have taken effect",
  "The input may already have been delivered",
  "restoreWindow was requested but the target is still not focused",
  "nothing was sent. Ask the user before retrying with restoreWindow",
  "window_not_responding",
];

it("never tells an agent to take the screen unasked, or to repeat an action it has not checked", () => {
  let foreground = 0;
  for (const code of ComputerUseErrorCode.literals) {
    for (const message of FAILURES) {
      const steps = computerRecoverySteps(code, message);
      for (const step of steps.filter((step) => step.includes("restoreWindow=true"))) {
        expect(step).toContain("only after they agree");
        foreground += 1;
      }
      if (code === "accessibility_error" || code === "action_timeout") {
        expect(steps[0], `${code}: ${message}`).toContain("Call computer_state");
      }
    }
  }
  expect(foreground).toBeGreaterThan(0);
  expect(
    computerRecoverySteps("window_not_focused", "restoreWindow was requested but failed"),
  ).toEqual([expect.stringContaining("do not retry with restoreWindow")]);
});

it("fits the guide in every driver's text budget, with only this system's section", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    expect(textBytes(computerGuide(platform, true))).toBeLessThanOrEqual(8_000);
    expect(textBytes(computerGuide(platform, false))).toBeLessThanOrEqual(8_000);
    expect(computerGuide(platform, true)).not.toMatch(/orca/iu);
  }
  expect(computerGuide("linux", true)).toContain("On Linux");
  expect(computerGuide("linux", true)).not.toContain("On macOS");
  expect(computerGuide("darwin", false)).not.toMatch(
    /fresh screenshot|newest screenshot|trust the/u,
  );
});
