// 职责：把 provider 结果写成模型可读的短文本：窗口定位、截图说明、动作核验结论、应用与窗口列表、本机能力与权限。
// 边界：纯函数；树文本的筛选与截断在 treeText.ts，预算由 handlers.ts 分配。
// 不变量：未核验或疑似无效的动作必须以 UNVERIFIED 明说；没有截图时必须说明原因与替代做法。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerUseOpenPermissionsResult, ComputerUseStatus } from "@n9tools/contracts";

import type { ComputerImageSupport } from "../../../computerUse/modelProfile.ts";
import type {
  ComputerActionMetadata,
  ComputerActionVerification,
  ComputerLaunchAppResult,
  ComputerListAppsResult,
  ComputerListWindowsResult,
  ComputerProviderCapabilities,
  ComputerScrollPosition,
  ComputerSnapshotData,
  ComputerWindowInfo,
  ComputerWindowListWindow,
} from "../../../computerUse/protocol.ts";

export const describeApps = ({ apps }: ComputerListAppsResult) =>
  apps.length === 0
    ? "No apps found."
    : apps
        .map((app) =>
          [
            app.name,
            ...(app.bundleId === null ? [] : [app.bundleId]),
            app.isRunning ? `pid:${app.pid}` : "not running",
            ...(app.accessory === true ? ["no Dock icon"] : []),
          ].join("  "),
        )
        .join("\n");

const describeSize = ({ width, height, x, y }: ComputerWindowInfo) =>
  `${width}x${height}${x === null || x === undefined || y === null || y === undefined ? "" : ` @ ${x},${y}`}`;

const windowTraits = (window: ComputerWindowInfo) => [
  ...(window.isMinimized === true ? ["minimized"] : []),
  ...(window.isOffscreen === true ? ["offscreen"] : []),
];

const describeWindow = (window: ComputerWindowListWindow) =>
  [
    ...(window.id === null || window.id === undefined ? [] : [`windowId ${window.id}`]),
    `windowIndex ${window.index}`,
    `"${window.title}"`,
    describeSize(window),
    ...(window.screenIndex === null || window.screenIndex === undefined
      ? []
      : [`screen ${window.screenIndex}`]),
    ...(window.isMain === true ? ["main"] : []),
    ...windowTraits(window),
  ].join("  ");

export const describeWindows = ({ app, windows }: ComputerListWindowsResult) =>
  windows.length === 0
    ? `${app.name} has no open windows. Ask the user to open one if you need it.`
    : [`Windows of ${app.name} (pid:${app.pid}):`, ...windows.map(describeWindow)].join("\n");

export const describeLaunch = (
  { app, launched, delivery }: ComputerLaunchAppResult,
  activated: boolean,
) =>
  `${launched ? "Launched" : "Already running, left as it was:"} ${app.name} (pid:${app.pid})${
    launched
      ? delivery === "foreground"
        ? activated
          ? " in the foreground"
          : ". It came to the foreground by itself, so tell the user"
        : " in the background"
      : ""
  }. Use computer_wait or computer_state to see its window.`;

type UnverifiedReason = Extract<ComputerActionVerification, { state: "unverified" }>["reason"];

const UNVERIFIED: Readonly<Record<UnverifiedReason, string>> = {
  synthetic_input: "the input was sent, but N9 cannot tell whether the app used it",
  clipboard_paste: "the paste was sent, but N9 cannot tell whether the app used it",
  accessibility_action_unasserted: "the app accepted the action, but its effect was not checked",
  provider_unavailable: "this machine's helper cannot check the effect",
  readback_unsupported: "the control does not let N9 read its value back",
  window_changed: "the window changed or closed, so the effect was not checked",
  value_mismatch: "the field does not hold the value that was set",
  suspected_noop:
    "it probably did nothing: the app accepted the action but its windows look the same",
  text_mismatch: "the focused field does not hold the text that was sent",
  scroll_direction_mismatch: "the content moved the opposite way",
  focus_not_text_field: "the focus was on a control that is not a text field",
};

const FALLBACK_REASON: Readonly<Record<ComputerActionMetadata["path"], UnverifiedReason>> = {
  accessibility: "accessibility_action_unasserted",
  clipboard: "clipboard_paste",
  synthetic: "synthetic_input",
};

const scrollValue = (value: number, decimals: number) =>
  Number.isInteger(value)
    ? String(value)
    : value.toFixed(decimals).replace(/0+$/u, "").replace(/\.$/u, "").replace(/^-0$/u, "0");

/** Enough decimals that a real movement never prints as the same number twice. */
const describeScroll = ({ axis, before, after }: ComputerScrollPosition) => {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return "";
  let decimals = 4;
  while (
    decimals < 12 &&
    before !== after &&
    scrollValue(before, decimals) === scrollValue(after, decimals)
  ) {
    decimals += 1;
  }
  return ` ${axis} scroll position ${scrollValue(before, decimals)} -> ${scrollValue(after, decimals)}.`;
};

export const describeAction = (name: string, action: ComputerActionMetadata | undefined) => {
  const how =
    action === undefined
      ? ""
      : ` (via ${action.path}${action.delivery === undefined ? "" : `, in the ${action.delivery}`})`;
  const scrolled =
    action?.scrollPosition === undefined ? "" : describeScroll(action.scrollPosition);
  const verification = action?.verification;
  if (verification?.state === "verified") {
    return `${name}${how}: verified by reading back the ${verification.property}.${scrolled}`;
  }
  const reason =
    verification?.reason ??
    (action === undefined ? "provider_unavailable" : FALLBACK_REASON[action.path]);
  const actual =
    verification?.actualPreview === null || verification?.actualPreview === undefined
      ? ""
      : ` It holds "${verification.actualPreview}".`;
  return `${name}${how}: UNVERIFIED, ${reason}: ${UNVERIFIED[reason]}.${actual}${scrolled} Check the state below before you rely on it.`;
};

export const describeSnapshot = ({ window, truncation, focusedElementId }: ComputerSnapshotData) =>
  [
    `Window: "${window.title}"`,
    ...(window.id === null || window.id === undefined ? [] : [`windowId ${window.id}`]),
    ...(window.index === null || window.index === undefined ? [] : [`windowIndex ${window.index}`]),
    `${describeSize(window)} points`,
    ...windowTraits(window),
    ...(focusedElementId === null ? [] : [`focused element ${focusedElementId}`]),
    ...(truncation?.truncated === true
      ? [
          `the app's tree is larger than the limit (${truncation.maxNodes ?? "unknown"} elements, ${truncation.maxDepth ?? "unknown"} levels); read a cut branch with rootElementIndex set to its parent`,
        ]
      : []),
  ].join(", ");

const NO_IMAGE: Readonly<
  Record<Extract<ComputerImageSupport, { readable: false }>["because"], string>
> = {
  driver: "this agent's app is not known to pass tool images to its model",
  model: "this model does not read images",
  unknown: "N9 does not know whether this model reads images",
};

export const describeUnreadable = (
  because: Extract<ComputerImageSupport, { readable: false }>["because"],
) =>
  `No screenshot: ${NO_IMAGE[because]}. Work with element indexes, or with window points: x, y and coordinateSpace=window.`;

const names = (group: Readonly<Record<string, boolean | undefined>>, supported: boolean) =>
  Object.entries(group).flatMap(([name, value]) => ((value === true) === supported ? [name] : []));

/** The provider's own names, one line per group, with what is missing next to what is there. */
export const describeCapabilities = ({
  platform,
  provider,
  providerVersion,
  protocolVersion,
  supports,
}: ComputerProviderCapabilities) =>
  [
    `Computer use on ${platform}: ${provider} ${providerVersion}, protocol ${protocolVersion}.`,
    ...Object.entries(supports).map(([group, entries]) => {
      const missing = names(entries, false);
      return `${group}: ${names(entries, true).join(", ") || "none"}${missing.length === 0 ? "" : ` (not: ${missing.join(", ")})`}`;
    }),
  ].join("\n");

export const describePermissions = (
  status: Extract<ComputerUseStatus, { state: "available" }>,
): string =>
  [
    status.permissions.length === 0
      ? "Permissions: this system needs none."
      : `Permissions: ${status.permissions.map(({ id, granted }) => `${id} ${granted ? "granted" : "MISSING"}`).join(", ")}.`,
    ...(status.sessionLocked === true
      ? [
          "The screen is locked, so nothing can be seen or controlled, and permissions can read as missing. Ask the user to unlock it.",
        ]
      : []),
  ].join("\n");

export const describeSetup = ({
  launchedHelper,
  launchQueued,
  nextStep,
  openedSettings,
}: ComputerUseOpenPermissionsResult) =>
  [
    launchQueued === true
      ? "The permission window is queued; a newer request or a reset may replace it."
      : launchedHelper
        ? `Opened the permission window${openedSettings ? " and System Settings" : ""} on the computer that runs this environment. Only the user can finish it there.`
        : "No window was opened.",
    nextStep === null ? "Every permission is granted." : `Next: ${nextStep} Then retry.`,
  ].join("\n");
