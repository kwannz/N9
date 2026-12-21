// 职责：把 computer use 动作翻译成脚本操作，并补全脚本响应里缺失的动作元数据与校验结果。
// 边界：纯函数；参数合法性由 ComputerUseService 事先检查。
// 不变量：只有回读证明了写入才标记 verified；其余一律 unverified 并给出原因。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type {
  ComputerActionMetadata,
  ComputerActionMethod,
  ComputerActionParams,
  ComputerActionVerification,
  ComputerObserveParams,
  ComputerProviderCapabilities,
} from "../protocol.ts";
import type { BridgeElement, BridgeRequest, BridgeSnapshot } from "./bridgeProtocol.ts";
import type { WindowTarget } from "./snapshotStore.ts";

type ActionCapability = keyof ComputerProviderCapabilities["supports"]["actions"];

const ACTIONS = {
  click: { tool: "click", capability: "click" },
  performSecondaryAction: { tool: "perform_secondary_action", capability: "performAction" },
  scroll: { tool: "scroll", capability: "scroll" },
  drag: { tool: "drag", capability: "drag" },
  typeText: { tool: "type_text", capability: "typeText" },
  pressKey: { tool: "press_key", capability: "pressKey" },
  hotkey: { tool: "hotkey", capability: "hotkey" },
  pasteText: { tool: "paste_text", capability: "pasteText" },
  setValue: { tool: "set_value", capability: "setValue" },
} as const satisfies Record<
  ComputerActionMethod,
  { readonly tool: string; readonly capability: ActionCapability }
>;

export function actionCapability(method: ComputerActionMethod): ActionCapability {
  return ACTIONS[method].capability;
}

export function observeRequest(params: Omit<ComputerObserveParams, "rootElementIndex">) {
  return {
    app: params.app,
    noScreenshot: params.noScreenshot === true,
    screenshotFormat: params.screenshotFormat === "jpeg" ? "jpeg" : undefined,
    screenshotScale: params.screenshotScale,
    screenshotMaxEdge: params.screenshotMaxEdge,
    restoreWindow: params.restoreWindow === true,
  } satisfies Partial<BridgeRequest>;
}

export function actionRequest(
  method: ComputerActionMethod,
  params: ComputerActionParams,
  current: BridgeSnapshot | null,
  elements: Pick<BridgeRequest, "element" | "fromElement" | "toElement">,
): BridgeRequest {
  return {
    ...observeRequest(params),
    ...elements,
    ...actionWindow(params, current),
    tool: ACTIONS[method].tool,
    x: params.x,
    y: params.y,
    from_x: params.fromX,
    from_y: params.fromY,
    to_x: params.toX,
    to_y: params.toY,
    click_count: params.clickCount,
    mouse_button: params.mouseButton,
    modifiers: params.modifiers,
    action: params.action,
    direction: params.direction,
    pages: params.pages,
    text: params.text,
    key: params.key,
    value: params.value,
  };
}

// An action without a window goes to the window the agent last saw, not to whichever is in front now.
function actionWindow(target: WindowTarget, current: BridgeSnapshot | null) {
  for (const { windowId, windowIndex } of [target, current ?? {}]) {
    if (windowId != null) return { windowId };
    if (windowIndex != null) return { windowIndex };
  }
  return {};
}

export function actionMetadata({
  method,
  params,
  reported,
  snapshot,
  element,
}: {
  readonly method: ComputerActionMethod;
  readonly params: ComputerActionParams;
  readonly reported: ComputerActionMetadata | undefined;
  readonly snapshot: BridgeSnapshot;
  readonly element: BridgeElement | undefined;
}): ComputerActionMetadata {
  const action: ComputerActionMetadata = reported ?? {
    path:
      method === "pasteText"
        ? "clipboard"
        : method === "setValue" || method === "performSecondaryAction"
          ? "accessibility"
          : "synthetic",
    actionName: method,
    fallbackReason: null,
  };
  return {
    ...action,
    targetWindowId: action.targetWindowId ?? snapshot.windowId ?? null,
    targetWindowIndex: action.targetWindowIndex ?? snapshot.windowIndex ?? null,
    verification:
      action.verification ??
      (method === "setValue"
        ? verifyValue(params, snapshot, element)
        : { state: "unverified", reason: UNVERIFIED_REASONS[action.path] }),
  };
}

const UNVERIFIED_REASONS = {
  synthetic: "synthetic_input",
  clipboard: "clipboard_paste",
  accessibility: "accessibility_action_unasserted",
} as const satisfies Record<ComputerActionMetadata["path"], string>;

export function isWindowChanged(action: ComputerActionMetadata): boolean {
  return (
    action.verification?.state === "unverified" && action.verification.reason === "window_changed"
  );
}

function verifyValue(
  params: ComputerActionParams,
  snapshot: BridgeSnapshot,
  element: BridgeElement | undefined,
): ComputerActionVerification {
  const expected = params.value ?? "";
  const elements = snapshot.elements ?? [];
  // A new render can reassign indexes, so prefer the runtime's own identity.
  const written =
    (element && elements.find((candidate) => sameIdentity(candidate, element))) ??
    elements.find((candidate) => candidate.index === params.elementIndex);
  const actual = written?.value;
  if (actual == null) return { state: "unverified", reason: "provider_unavailable" };
  if (readbackCannotDecide(actual, expected)) {
    return { state: "unverified", reason: "readback_unsupported" };
  }
  return actual === expected
    ? { state: "verified", property: "value" }
    : { state: "unverified", reason: "value_mismatch", actualPreview: actual };
}

// The runtimes show secure fields as "[redacted]" and cut longer values to a prefix plus "...",
// neither of which can prove or disprove the write.
const VALUE_TEXT_LIMIT = 500;

function readbackCannotDecide(actual: string, expected: string): boolean {
  if (actual === "[redacted]") return true;
  const shown = actual.endsWith("...") ? actual.slice(0, -3) : undefined;
  return (
    shown !== undefined &&
    shown.length >= VALUE_TEXT_LIMIT &&
    shown.length < expected.length &&
    expected.startsWith(shown)
  );
}

function sameIdentity(left: BridgeElement, right: BridgeElement): boolean {
  if (Array.isArray(left.runtimeId) && Array.isArray(right.runtimeId)) {
    return left.runtimeId.join(".") === right.runtimeId.join(".");
  }
  return Boolean(left.automationId) && left.automationId === right.automationId;
}
