// 职责：校验 computer_act 的扁平参数，并翻译成 provider 的方法与字段；报错时点名缺少或多余的字段。
// 边界：纯函数；坐标原样返回，由 handlers.ts 按 coordinateSpace 换算后再合并进 provider 参数。
// 不变量：返回的计划里，元素与坐标二选一且各自成对；多余字段一律拒绝，避免输入落到错误的位置。
import * as Result from "effect/Result";

import type { ComputerActionMethod, ComputerActionParams } from "../../../computerUse/protocol.ts";
import type { Point } from "./coordinates.ts";
import type { COMPUTER_ACTIONS, ComputerActInput } from "./tools.ts";

type Field = Exclude<
  keyof ComputerActInput,
  | "action"
  | "app"
  | "windowId"
  | "windowIndex"
  | "restoreWindow"
  | "fullTree"
  | `screenshot${string}`
>;
export type InputAction = Exclude<(typeof COMPUTER_ACTIONS)[number], "launch">;

interface ActionRule {
  readonly method: ComputerActionMethod;
  readonly required: ReadonlyArray<Field>;
  readonly optional: ReadonlyArray<Field>;
}

const RULES: Readonly<Record<InputAction, ActionRule>> = {
  click: {
    method: "click",
    required: [],
    optional: [
      "elementIndex",
      "x",
      "y",
      "coordinateSpace",
      "mouseButton",
      "clickCount",
      "modifiers",
    ],
  },
  type: { method: "typeText", required: ["text"], optional: ["elementIndex"] },
  paste: { method: "pasteText", required: ["text"], optional: [] },
  set_value: { method: "setValue", required: ["elementIndex", "text"], optional: [] },
  press_key: { method: "pressKey", required: ["key"], optional: ["allowSystemShortcut"] },
  hotkey: { method: "hotkey", required: ["key"], optional: ["allowSystemShortcut"] },
  scroll: {
    method: "scroll",
    required: ["direction"],
    optional: ["elementIndex", "x", "y", "coordinateSpace", "pages"],
  },
  drag: {
    method: "drag",
    required: [],
    optional: ["elementIndex", "toElementIndex", "x", "y", "toX", "toY", "coordinateSpace"],
  },
  secondary_action: {
    method: "performSecondaryAction",
    required: ["elementIndex", "secondaryAction"],
    optional: [],
  },
};

const FIELDS: ReadonlyArray<Field> = [
  "elementIndex",
  "x",
  "y",
  "toElementIndex",
  "toX",
  "toY",
  "coordinateSpace",
  "text",
  "key",
  "allowSystemShortcut",
  "direction",
  "pages",
  "mouseButton",
  "clickCount",
  "modifiers",
  "secondaryAction",
  "activate",
];

export interface ComputerActionPlan {
  readonly method: ComputerActionMethod;
  readonly params: Omit<ComputerActionParams, "app">;
  readonly usesElements: boolean;
  /** As the agent gave them: screenshot pixels unless `space` is "window". A drag has two. */
  readonly points:
    | { readonly space: "screenshot" | "window"; readonly from: Point; readonly to?: Point }
    | undefined;
}

const list = (fields: ReadonlyArray<string>) =>
  fields.length < 2 ? (fields[0] ?? "") : `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;

/** What a launch cannot take, or undefined when it can run. */
export const launchProblem = (input: ComputerActInput): string | undefined => {
  if (input.app.trim() === "") return "launch has an empty app.";
  if (input.restoreWindow === true) {
    return "launch does not take restoreWindow. Use activate to bring the app forward, and only when the user asked for that.";
  }
  const surplus = [
    ...FIELDS.filter((field) => field !== "activate"),
    "windowId" as const,
    "windowIndex" as const,
  ].filter((field) => input[field] !== undefined);
  return surplus.length === 0 ? undefined : `launch does not take ${list(surplus)}.`;
};

type Place =
  | { readonly elementIndex: number }
  | { readonly point: Point }
  | { readonly problem: string };

const place = (
  action: string,
  fields: readonly [Field, Field, Field],
  [elementIndex, x, y]: readonly [number | undefined, number | undefined, number | undefined],
): Place => {
  const [elementField, xField, yField] = fields;
  if (elementIndex !== undefined) {
    return x === undefined && y === undefined
      ? { elementIndex }
      : { problem: `${action} takes ${elementField} or ${xField} and ${yField}, not both.` };
  }
  if (x !== undefined && y !== undefined) return { point: { x, y } };
  if (x !== undefined || y !== undefined) {
    return { problem: `${action} is missing ${x === undefined ? xField : yField}.` };
  }
  return { problem: `${action} is missing ${elementField} (or ${xField} and ${yField}).` };
};

export const planComputerAction = (
  action: InputAction,
  input: ComputerActInput,
): Result.Result<ComputerActionPlan, string> => {
  const rule = RULES[action];
  const missing = rule.required.filter((field) => input[field] === undefined);
  if (missing.length > 0) return Result.fail(`${action} is missing ${list(missing)}.`);
  const surplus = FIELDS.filter(
    (field) =>
      input[field] !== undefined &&
      !rule.required.includes(field) &&
      !rule.optional.includes(field),
  );
  if (surplus.length > 0) {
    return Result.fail(
      `${action} does not take ${list(surplus)}.${
        action === "paste" && surplus.includes("elementIndex")
          ? " It pastes at the focus, so click the field first."
          : ""
      }`,
    );
  }
  if (input.text === "" && action !== "set_value") return Result.fail(`${action} has empty text.`);
  if (input.key !== undefined) {
    if (input.key.trim() === "") return Result.fail(`${action} has an empty key.`);
    const combination = /[^+]\+[^]/.test(input.key);
    if (action === "hotkey" && !combination) {
      return Result.fail(
        "hotkey needs a modifier and a key, such as cmd+s. Use press_key for one key.",
      );
    }
    if (action === "press_key" && combination) {
      return Result.fail("press_key takes one key. Use hotkey for a combination.");
    }
  }
  if (input.pages !== undefined && input.pages <= 0) {
    return Result.fail("pages must be above 0. Use direction to scroll the other way.");
  }
  if (input.clickCount !== undefined && (input.clickCount < 1 || input.clickCount > 3)) {
    return Result.fail("clickCount must be 1, 2 or 3.");
  }

  const plan = (
    params: ComputerActionPlan["params"],
    points?: { readonly from: Point; readonly to?: Point },
  ): Result.Result<ComputerActionPlan, string> =>
    Result.succeed({
      method: rule.method,
      params,
      usesElements: params.elementIndex !== undefined || params.fromElementIndex !== undefined,
      points:
        points === undefined
          ? undefined
          : { space: input.coordinateSpace ?? "screenshot", ...points },
    });
  const start = place(action, ["elementIndex", "x", "y"], [input.elementIndex, input.x, input.y]);

  switch (action) {
    case "click":
    case "scroll": {
      if ("problem" in start) return Result.fail(start.problem);
      const params = {
        ...(input.mouseButton === undefined ? {} : { mouseButton: input.mouseButton }),
        ...(input.clickCount === undefined ? {} : { clickCount: input.clickCount }),
        ...(input.modifiers === undefined ? {} : { modifiers: input.modifiers }),
        ...(input.direction === undefined ? {} : { direction: input.direction }),
        ...(input.pages === undefined ? {} : { pages: input.pages }),
      };
      return "point" in start
        ? plan(params, { from: start.point })
        : plan({ ...params, elementIndex: start.elementIndex });
    }
    case "drag": {
      if ("problem" in start) return Result.fail(start.problem);
      const end = place(
        action,
        ["toElementIndex", "toX", "toY"],
        [input.toElementIndex, input.toX, input.toY],
      );
      if ("problem" in end) return Result.fail(end.problem);
      if ("point" in start && "point" in end) return plan({}, { from: start.point, to: end.point });
      if ("elementIndex" in start && "elementIndex" in end) {
        return plan({ fromElementIndex: start.elementIndex, toElementIndex: end.elementIndex });
      }
      return Result.fail(
        "drag must start and end the same way: elementIndex and toElementIndex, or x, y, toX and toY.",
      );
    }
    case "set_value":
      return plan({ elementIndex: input.elementIndex!, value: input.text! });
    case "secondary_action":
      return plan({ elementIndex: input.elementIndex!, action: input.secondaryAction! });
    case "type":
      return plan({
        text: input.text!,
        ...(input.elementIndex === undefined ? {} : { elementIndex: input.elementIndex }),
      });
    case "paste":
      return plan({ text: input.text! });
    case "press_key":
    case "hotkey":
      return plan({
        key: input.key!,
        ...(input.allowSystemShortcut === undefined
          ? {}
          : { allowSystemShortcut: input.allowSystemShortcut }),
      });
  }
};
