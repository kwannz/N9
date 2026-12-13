// 职责：Pi 注入扩展共享的环境键名、命令名与 T4 指令文本常量。
// 边界：构建期由 scripts/build-pi-extension.ts 打包进单文件；运行在用户 Pi 进程内，只有这里允许导入 T4 常量（打包时内联）。
// 不变量：键名/命令名必须与 server/adapter.ts 的引用一致；指令文本必须逐字取自 T4 常量，不得改写。

import {
  T4_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T4_CODE_ORCHESTRATION_INSTRUCTIONS,
} from "@t4tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t4tools/provider-core/server/runtimeInstructions";
import { SKILL_TRAILING_PUNCTUATION } from "@t4tools/shared/composerInlineTokens";
import { SCRIPT_PUNCTUATION } from "@t4tools/shared/markdownLinks";

export const T4_MCP_BROWSER_TOOLS_ENV = "T4_MCP_BROWSER_TOOLS";
export const T4_MCP_URL_ENV = "T4_MCP_URL";
export const T4_MCP_BEARER_ENV = "T4_MCP_BEARER_TOKEN";
export const T4_PI_RUNTIME_MODE_ENV = "T4_PI_RUNTIME_MODE";
export const T4_PI_MCP_EXTENSION_PATH_ENV = "T4_PI_MCP_EXTENSION_PATH";

export const PI_T4_SERVICE_TIER_COMMAND = "t4-service-tier";
export const PI_T4_PREPARED_COMPACTION_COMMAND = "t4-prepared-compaction";
// Pi reports no compaction settings over RPC, so the extension reports its model's compaction
// point as this status whenever a turn starts or the model changes.
export const PI_T4_COMPACTION_POINT_STATUS = "t4-compaction-point";
// Turns that status on; T4 sends it before each turn while background compaction is on.
export const PI_T4_COMPACTION_POINT_COMMAND = "t4-compaction-point";

export const T4_EXTENSION_BROWSER_INSTRUCTIONS = T4_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
export const T4_EXTENSION_ORCHESTRATION_INSTRUCTIONS = T4_CODE_ORCHESTRATION_INSTRUCTIONS.trim();
export const T4_EXTENSION_PULL_REQUEST_INSTRUCTIONS = PULL_REQUEST_LINKING_INSTRUCTIONS;

// These tools trigger file-change approvals, bypassed by Auto-accept edits.
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

// Pi's built-in compaction.reserveTokens.
export const T4_EXTENSION_DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
// Anthropic models with fast mode (the `speed` field, no beta header); Pi's catalog lists no tiers for them.
export const PI_ANTHROPIC_FAST_MODE_MODELS = [
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-opus-5-5",
] as const;
export const T4_EXTENSION_ANTHROPIC_FAST_MODE_MODELS = new Set<string>(
  PI_ANTHROPIC_FAST_MODE_MODELS,
);

export const T4_EXTENSION_SKILL_MENTION_PATTERN = new RegExp(
  String.raw`(?<=(?:^|\s|${SCRIPT_PUNCTUATION.source})[*~]*)\p{Sc}((?:(?!${SCRIPT_PUNCTUATION.source})\S)+)`,
  "gu",
);
export const T4_EXTENSION_SKILL_TRAILING_PUNCTUATION = new Set(SKILL_TRAILING_PUNCTUATION);
export const T4_EXTENSION_CURRENCY_NAME_PATTERN = /^[0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?$/;

export type T4ExtensionRuntimeMode =
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export function t4ExtensionEnv(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

/** T4 Harness 权限扩展成功注册后写入的进程内标记；未写入时基础扩展必须继续审批。 */
export const T4_PERMISSIONS_ACTIVE_GLOBAL = "__t4HarnessPermissionsActive";

/**
 * 基础扩展在本轮 `session_before_compact` 接受了 T4 预制压缩时置真。
 * 压缩绑定后于基础扩展执行，据此让路，避免覆盖 T4 已付模型调用生成的摘要。
 */
export const T4_PREPARED_COMPACTION_USED_GLOBAL = "__t4PreparedCompactionUsedThisEmit";

export function t4HarnessPermissionsLoaded(): boolean {
  return (globalThis as Record<string, unknown>)[T4_PERMISSIONS_ACTIVE_GLOBAL] === true;
}
