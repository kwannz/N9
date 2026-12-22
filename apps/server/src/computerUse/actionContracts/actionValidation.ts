// 职责：在任何 provider 收到请求之前校验动作与观察参数，返回第一个问题。
// 边界：纯函数；由 ComputerUseService 统一调用，因此各平台 provider 收到的输入都已检查。
// 不变量：元素索引与坐标二选一；系统快捷键默认拒绝，仅 allowSystemShortcut 为 true 时放行。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError } from "@n9tools/contracts";

import type {
  ComputerActionMethod,
  ComputerActionParams,
  ComputerObserveParams,
  ComputerProvider,
} from "../protocol.ts";
import { blockedKeyComboEffect } from "./blockedKeyCombos.ts";
import { clickModifiersProblem, hotkeyProblem, pressKeyProblem } from "./keySpec.ts";

const MAX_PASTE_BYTES = 16 * 1024 * 1024;

type Problem = string | null;

export function validateApp(app: unknown): ComputerUseError | null {
  return invalidArgument(nonEmptyString("app", app));
}

export function validateObserveParams(params: ComputerObserveParams): ComputerUseError | null {
  return invalidArgument(
    windowProblem(params) ??
      optional("rootElementIndex", params.rootElementIndex, nonNegativeInteger),
  );
}

export function validateActionParams(
  method: ComputerActionMethod,
  params: ComputerActionParams,
  platform: ComputerProvider["platform"],
): ComputerUseError | null {
  const problem = windowProblem(params) ?? actionProblem(method, params);
  if (problem !== null) return invalidArgument(problem);
  if (method !== "pressKey" && method !== "hotkey") return null;
  if (params.allowSystemShortcut === true || params.key === undefined) return null;
  const effect = blockedKeyComboEffect(params.key, platform);
  return effect === null
    ? null
    : new ComputerUseError({
        code: "system_shortcut_blocked",
        reason: `'${params.key}' would ${effect}, so computer use refuses it. Set allowSystemShortcut only when the user asked for this exact shortcut.`,
      });
}

const invalidArgument = (reason: Problem): ComputerUseError | null =>
  reason === null ? null : new ComputerUseError({ code: "invalid_argument", reason });

function windowProblem(params: Omit<ComputerObserveParams, "rootElementIndex">): Problem {
  return (
    nonEmptyString("app", params.app) ??
    (params.windowId !== undefined && params.windowIndex !== undefined
      ? "Window targeting accepts either windowId or windowIndex, not both"
      : null) ??
    optional("windowId", params.windowId, nonNegativeInteger) ??
    optional("windowIndex", params.windowIndex, nonNegativeInteger) ??
    optional("screenshotScale", params.screenshotScale, positiveNumber) ??
    optional("screenshotMaxEdge", params.screenshotMaxEdge, positiveInteger)
  );
}

function actionProblem(method: ComputerActionMethod, params: ComputerActionParams): Problem {
  switch (method) {
    case "click":
      return (
        elementOrPoint("Click", params) ??
        optional("clickCount", params.clickCount, positiveInteger) ??
        optional("mouseButton", params.mouseButton, oneOf("left", "right", "middle")) ??
        optional("modifiers", params.modifiers, (name, value) =>
          typeof value === "string" ? clickModifiersProblem(value) : `${name} must be a string`,
        )
      );
    case "performSecondaryAction":
      return (
        nonNegativeInteger("elementIndex", params.elementIndex) ??
        nonEmptyString("action", params.action)
      );
    case "scroll":
      return (
        elementOrPoint("Scroll", params) ??
        oneOf("up", "down", "left", "right")("direction", params.direction) ??
        optional("pages", params.pages, positiveNumber)
      );
    case "drag":
      return dragProblem(params);
    case "typeText":
      return (
        optional("elementIndex", params.elementIndex, nonNegativeInteger) ??
        nonEmptyString("text", params.text)
      );
    case "pasteText":
      return (
        nonEmptyString("text", params.text) ??
        (Buffer.byteLength(params.text ?? "") > MAX_PASTE_BYTES
          ? "Text is too large to paste; the limit is 16 MiB"
          : null)
      );
    case "pressKey":
      return nonEmptyString("key", params.key) ?? pressKeyProblem(params.key ?? "");
    case "hotkey":
      return nonEmptyString("key", params.key) ?? hotkeyProblem(params.key ?? "");
    case "setValue":
      return (
        nonNegativeInteger("elementIndex", params.elementIndex) ??
        // An empty value clears the field.
        (typeof params.value === "string" ? null : "Missing value")
      );
  }
}

function elementOrPoint(action: "Click" | "Scroll", params: ComputerActionParams): Problem {
  const { elementIndex, x, y } = params;
  if (elementIndex !== undefined) {
    return x === undefined && y === undefined
      ? nonNegativeInteger("elementIndex", elementIndex)
      : `${action} accepts either elementIndex or coordinates, not both`;
  }
  if (x === undefined && y === undefined) {
    return `${action} requires elementIndex or both x and y`;
  }
  if (x === undefined || y === undefined) return `${action} coordinates require both x and y`;
  return finiteNumber("x", x) ?? finiteNumber("y", y);
}

function dragProblem(params: ComputerActionParams): Problem {
  const { fromElementIndex, toElementIndex, fromX, fromY, toX, toY } = params;
  const points = [fromX, fromY, toX, toY];
  const hasElement = fromElementIndex !== undefined || toElementIndex !== undefined;
  const hasPoint = points.some((point) => point !== undefined);
  if (hasElement && hasPoint) return "Drag accepts either element indexes or coordinates, not both";
  if (hasElement) {
    return fromElementIndex === undefined || toElementIndex === undefined
      ? "Drag element targeting requires both fromElementIndex and toElementIndex"
      : (nonNegativeInteger("fromElementIndex", fromElementIndex) ??
          nonNegativeInteger("toElementIndex", toElementIndex));
  }
  if (!hasPoint) {
    return "Drag requires fromElementIndex and toElementIndex, or all of fromX, fromY, toX and toY";
  }
  return points.some((point) => point === undefined)
    ? "Drag coordinates require fromX, fromY, toX and toY"
    : (finiteNumber("fromX", fromX) ??
        finiteNumber("fromY", fromY) ??
        finiteNumber("toX", toX) ??
        finiteNumber("toY", toY));
}

type Check = (name: string, value: unknown) => Problem;

const optional = (name: string, value: unknown, check: Check): Problem =>
  value === undefined ? null : check(name, value);

const nonEmptyString: Check = (name, value) =>
  typeof value === "string" && value.length > 0 ? null : `Missing ${name}`;

const nonNegativeInteger: Check = (name, value) =>
  Number.isSafeInteger(value) && Number(value) >= 0
    ? null
    : `${name} must be a non-negative integer`;

const positiveInteger: Check = (name, value) =>
  Number.isSafeInteger(value) && Number(value) > 0 ? null : `${name} must be a positive integer`;

const positiveNumber: Check = (name, value) =>
  Number.isFinite(value) && Number(value) > 0 ? null : `${name} must be a positive number`;

const finiteNumber: Check = (name, value) =>
  Number.isFinite(value) ? null : `${name} must be a finite number`;

const oneOf =
  (...allowed: ReadonlyArray<string>): Check =>
  (name, value) =>
    typeof value === "string" && allowed.includes(value)
      ? null
      : `Unsupported ${name}; expected ${allowed.join(", ")}`;
