// 职责：把 computer use 失败变成“错误码 + 说明 + 下一步”，下一步只提 N9 的工具名。
// 边界：只产出文本；授权拒绝走 OrchestratorMcpFailure，不经过这里。
// 不变量：给智能体的全文只在 agentText 里，message 会进 trace，只含错误码和固定句子；
//         restoreWindow 与 allowSystemShortcut 只以“用户同意或明确要求之后”的形式出现；结果未知的动作必须先查状态再谈重试。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError, ComputerUseErrorCode } from "@n9tools/contracts";
import * as Schema from "effect/Schema";

import { FailureCode } from "../../ToolFailures.ts";

export class ComputerToolFailure extends Schema.TaggedError<ComputerToolFailure>()(
  "ComputerToolFailure",
  {
    code: ComputerUseErrorCode,
    reason: Schema.String,
    nextSteps: Schema.Array(Schema.String),
  },
) {
  /** Failed spans record this, and `reason` can quote what an app shows. */
  override get message(): string {
    return `${this.code}: The computer tool call failed.`;
  }
  get agentText(): string {
    return [
      `${this.code}: ${this.reason}`,
      ...(this.nextSteps.length === 0 ? [] : ["Next steps:"]),
      ...this.nextSteps.map((step) => `- ${step}`),
    ].join("\n");
  }
  get [FailureCode]() {
    return this.code;
  }
}

export const COMPUTER_USE_SETTINGS =
  "Settings → Devices → Computer use (on mobile, Settings → Threads)";

const READ_AGAIN = "Call computer_state for the app again and act on the fresh result.";
const ASK_FOR_FOREGROUND =
  "If only foreground input can do it, stop and tell the user what needs the foreground. Use restoreWindow=true only after they agree: it brings the app forward and takes over their screen, keyboard and pointer. Never add it on your own.";

const askForPermission = (message: string) => {
  const accessibility = /accessibility/iu.test(message);
  const screenshots = /screen ?recording|screenshot/iu.test(message);
  const id =
    accessibility === screenshots ? "all" : accessibility ? "accessibility" : "screenshots";
  return `Call computer_setup with openPermissions=${id}. It opens the permission window on the computer that runs this environment, where only the user can grant it, or later in ${COMPUTER_USE_SETTINGS}. Tell them, then retry.`;
};

export const computerRecoverySteps = (
  code: ComputerUseErrorCode,
  message: string,
): ReadonlyArray<string> => {
  switch (code) {
    case "app_not_found":
      return [
        "Call computer_apps and retry with the exact app name, bundle id or pid:N.",
        "If it is not running, start it with computer_act action=launch, or ask the user to where launch is unsupported.",
        "For a website or web app, name the desktop browser that shows it. App names never refer to websites.",
      ];
    case "app_blocked":
      return ["Do not use this app through these tools. Ask the user to handle it."];
    case "app_launch_failed":
      return [
        "Call computer_apps to check whether it started and to get its exact name.",
        "Ask the user to start it if it is not running.",
      ];
    case "system_shortcut_blocked":
      return [
        "Do not retry this shortcut. Reach the goal with a button or menu item, or ask the user to do it.",
        "Use allowSystemShortcut=true only when the user explicitly asked for this exact shortcut.",
      ];
    case "window_not_found":
      return [
        "Call computer_apps with this app to list its windows and target one of them.",
        "If none is listed or usable, ask the user to open or show one. Do not add restoreWindow just to see it.",
      ];
    case "window_not_focused":
      if (message.includes("may already have been delivered")) {
        return [
          "Call computer_state and check whether the action already took effect before retrying it.",
        ];
      }
      return message.includes("was requested") ||
        message.includes("did not focus the target window")
        ? [
            "The window could not be brought forward, so do not retry with restoreWindow. Ask the user to bring it forward or to check permissions, or use action=set_value for an editable field.",
          ]
        : [
            "Nothing was sent. For an editable field use action=set_value, or action=type with elementIndex.",
            ASK_FOR_FOREGROUND,
          ];
    case "background_unavailable":
      return [
        "For a popup menu or select, use action=set_value on that element instead of clicking.",
        "Otherwise try set_value or secondary_action if one fits.",
        ASK_FOR_FOREGROUND,
      ];
    case "window_stale":
      return ["Call computer_apps with this app to list its current windows.", READ_AGAIN];
    case "provider_incompatible":
      return [
        "Nothing was sent, and a retry gives the same answer. Tell the user what the message says: update N9 on that computer, or use computer use from the N9 desktop app.",
      ];
    case "unsupported_capability":
      return [
        "This machine cannot do that. Call computer_setup to see what it supports, and use another action such as set_value or click.",
        "If the message names something missing on the machine, tell the user.",
      ];
    case "permission_denied":
      return message.includes("target_elevated")
        ? [
            "Do not retry. The app runs as administrator and N9 does not. Ask the user to handle this window.",
          ]
        : [askForPermission(message)];
    case "screen_locked":
      return [
        "Ask the user to unlock the screen.",
        "Then call computer_state and check whether an earlier action already took effect.",
      ];
    case "element_not_found":
      return [READ_AGAIN, "Never guess an index or reuse one from before the window changed."];
    case "element_not_clickable":
      return message.includes(" is covered by ")
        ? [
            "Call computer_state and close or answer what covers the element, then click it with a fresh index.",
            "Do not click by coordinates to get past the cover.",
          ]
        : message.includes(" out of view")
          ? ["Scroll its container with action=scroll, then click it with a fresh index."]
          : [
              "Choose a parent or child element that can be clicked, or use x and y (with coordinateSpace=window if you get no screenshots).",
            ];
    case "element_not_enabled":
      return [
        "Nothing was sent. Do what enables the element first, such as filling required fields.",
        "computer_wait until=enabled tells you when it is ready. Do not click it by coordinates instead.",
      ];
    case "action_not_supported":
      return [
        "Call computer_state and use a secondary action the element lists, or click or set_value instead.",
      ];
    case "value_not_settable":
      return [
        "Choose an element that the tree marks settable, or click the field and use action=type.",
      ];
    case "invalid_argument":
      return ["Fix the arguments as the message says. Do not repeat the same call."];
    case "action_timeout":
      return [
        "Call computer_state first: the action may already have taken effect.",
        message.includes("window_not_responding")
          ? "If the app stays unresponsive, ask the user to restart it. Do not keep sending it input."
          : "Retry only if it did not, with a simpler action or screenshot=false.",
      ];
    case "wait_timeout":
      return [
        "Call computer_state to see what the app shows now.",
        "Wait again only if the app is still working; otherwise match text that the tree really shows.",
      ];
    case "verification_failed":
      return [
        "Call computer_state and check which field holds the value; another one may have changed.",
        "Do not repeat the same set_value. Click the field, select all with a hotkey, then use action=type.",
      ];
    case "screenshot_failed":
      return [
        "Call computer_state with screenshot=false if the tree is enough.",
        ...(/permission|recording/iu.test(message) ? [askForPermission(message)] : []),
      ];
    case "accessibility_error":
      return [
        "The action may already have run, and running it again can undo it. Call computer_state and check before you repeat it.",
        "Call computer_setup to check the helper and its permissions. Do not repeat the same action while nothing has changed.",
        ...(/permission/iu.test(message) ? [askForPermission(message)] : []),
      ];
  }
};

export const computerFailure = (
  code: ComputerUseErrorCode,
  reason: string,
  nextSteps = computerRecoverySteps(code, reason),
) => new ComputerToolFailure({ code, reason, nextSteps });

/**
 * The helpers name their own commands and parameters. Only these fixed phrases change, so the app
 * names and element text in the same message stay as they are.
 */
const HELPER_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\brun list-windows\b/gu, "call computer_apps with this app"],
  [/\b(set|use|with) noScreenshot\b/giu, "$1 screenshot=false"],
  [/\brun typeText without elementIndex\b/gu, "use action=type without elementIndex"],
  [/\bwith typeText without elementIndex\b/gu, "with action=type without elementIndex"],
  [/\bpressKey Return\b/gu, "action=press_key with key=Return"],
  [/\(click with elementIndex, setValue\b/gu, "(click with elementIndex, set_value"],
  [/\bset_value, typeText with elementIndex\b/gu, "set_value, type with elementIndex"],
  [/\b(use|with) setValue\b/giu, "$1 action=set_value"],
  [/\buse paste_text\b/gu, "use action=paste"],
];

export const inToolWords = (helperMessage: string) =>
  HELPER_WORDS.reduce((text, [phrase, words]) => text.replace(phrase, words), helperMessage);

export const fromComputerUseError = ({ code, message, screenText }: ComputerUseError) => {
  const reason = inToolWords(message);
  return computerFailure(
    code,
    screenText === undefined ? reason : `${reason} ${screenText}`,
    computerRecoverySteps(code, reason),
  );
};
