// 职责：统一动作结果的验证字段，并把“回读与请求值矛盾”的结果转成失败。
// 边界：纯函数；所有 provider 的动作结果都经由 ComputerUseService 走这里。
// 不变量：每个带 action 的结果都有 verification；已被回读否定的写入绝不能以成功返回；字段内容只放进 screenText，不进 reason。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError } from "@n9tools/contracts";

import type { ComputerActionResult } from "../protocol.ts";

const UNVERIFIED_REASON = {
  synthetic: "synthetic_input",
  clipboard: "clipboard_paste",
  accessibility: "accessibility_action_unasserted",
} as const;

export function withVerification(result: ComputerActionResult): ComputerActionResult {
  const { action } = result;
  if (!action || action.verification) return result;
  return {
    ...result,
    action: {
      ...action,
      verification: { state: "unverified", reason: UNVERIFIED_REASON[action.path] },
    },
  };
}

export function contradictedAction(result: ComputerActionResult): ComputerUseError | null {
  const verification = result.action?.verification;
  if (verification?.state !== "unverified" || verification.reason !== "value_mismatch") return null;
  return new ComputerUseError({
    code: "verification_failed",
    reason:
      "Setting the value did not take effect: after the write the element does not read back as the requested value.",
    ...(typeof verification.actualPreview === "string"
      ? { screenText: `The element reads ${JSON.stringify(verification.actualPreview)}.` }
      : {}),
  });
}
