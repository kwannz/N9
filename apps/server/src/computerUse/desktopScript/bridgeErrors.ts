// 职责：把运行时脚本的错误文本映射为 ComputerUseError 的错误码。
// 边界：两个脚本只返回文本，只有本文件解释它；工具层只看错误码。
// 不变量：自带错误码前缀的拒绝必须保留原码；规则自上而下匹配，顺序就是优先级。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError, type ComputerUseErrorCode } from "@n9tools/contracts";

const MAX_REASON_CHARS = 2_000;

const RULES: ReadonlyArray<readonly [RegExp, ComputerUseErrorCode]> = [
  [/^background_unavailable:/, "background_unavailable"],
  [/^element_not_enabled:/, "element_not_enabled"],
  [/^unsupported_capability:/, "unsupported_capability"],
  [/text_input_incomplete|window_not_responding/i, "action_timeout"],
  [/target_elevated/i, "permission_denied"],
  [/appNotFound|app not found/i, "app_not_found"],
  [/appBlocked|app blocked/i, "app_blocked"],
  [/app_launch_failed/, "app_launch_failed"],
  [
    /unsupported capability|hotkey.*require|paste_text requires|modified clicks require xdotool|GDK is required for non-character key synthesis/i,
    "unsupported_capability",
  ],
  [
    /unsupported mouse button|unsupported scroll direction|outside the target window|unsupported (?:key|modifier)|windowId is not supported|must be a positive|must be a finite number|\b(?:x|y|from_x|from_y|to_x|to_y|pages|click_count|text|key|direction) is required\b/i,
    "invalid_argument",
  ],
  [/not a valid secondary action|action.*not supported/i, "action_not_supported"],
  [/not settable/i, "value_not_settable"],
  [/stale element|fresh element index/i, "element_not_found"],
  [/windowStale|window stale/i, "window_stale"],
  [
    /window_not_focused|keyboard input requires.*window.*focused|target window.*focused/i,
    "window_not_focused",
  ],
  [/screenshot_failed|screenshot.*failed|screen recording|payload cap/i, "screenshot_failed"],
  [
    /window_not_found|windowNotFound|No top-level(?: AT-SPI| UI Automation)? window|has no (?:on-screen |accessibility )?window|could not match accessibility window|unknown window(?:_index| id)?/i,
    "window_not_found",
  ],
  [/permission|desktop session|DBUS|XDG_RUNTIME_DIR|AT-SPI/i, "permission_denied"],
  [
    /element_not_found|unknown element_index|element \d+ is stale|element indexes require/i,
    "element_not_found",
  ],
];

export function mapBridgeError(message: string): ComputerUseError {
  const reason = (message.trim() || "The computer-use runtime failed.").slice(0, MAX_REASON_CHARS);
  const code = RULES.find(([pattern]) => pattern.test(reason))?.[1] ?? "accessibility_error";
  return new ComputerUseError({ code, reason });
}
