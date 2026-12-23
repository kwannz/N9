// 职责：Pi 注入扩展共享的环境键名、命令名与 N9 指令文本常量。
// 边界：构建期由 scripts/build-pi-extension.ts 打包进单文件；运行在用户 Pi 进程内，只有这里允许导入 N9 常量（打包时内联）。
// 不变量：键名/命令名必须与 server/adapter.ts 的引用一致；指令文本必须逐字取自 N9 常量，不得改写。

import {
  N9_CODE_BROWSER_TOOL_INSTRUCTIONS,
  N9_CODE_ORCHESTRATION_INSTRUCTIONS,
} from "@n9tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@n9tools/provider-core/server/runtimeInstructions";
import { SKILL_TRAILING_PUNCTUATION } from "@n9tools/shared/composerInlineTokens";
import { SCRIPT_PUNCTUATION } from "@n9tools/shared/markdownLinks";

export const N9_MCP_BROWSER_TOOLS_ENV = "N9_MCP_BROWSER_TOOLS";
export const N9_MCP_URL_ENV = "N9_MCP_URL";
export const N9_MCP_BEARER_ENV = "N9_MCP_BEARER_TOKEN";
export const N9_PI_RUNTIME_MODE_ENV = "N9_PI_RUNTIME_MODE";
export const N9_PI_MCP_EXTENSION_PATH_ENV = "N9_PI_MCP_EXTENSION_PATH";

export const PI_N9_SERVICE_TIER_COMMAND = "n9-service-tier";
export const PI_N9_PREPARED_COMPACTION_COMMAND = "n9-prepared-compaction";
// Pi reports no compaction settings over RPC, so the extension reports its model's compaction
// point as this status whenever a turn starts or the model changes.
export const PI_N9_COMPACTION_POINT_STATUS = "n9-compaction-point";
// Turns that status on; N9 sends it before each turn while background compaction is on.
export const PI_N9_COMPACTION_POINT_COMMAND = "n9-compaction-point";

export const N9_EXTENSION_BROWSER_INSTRUCTIONS = N9_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
export const N9_EXTENSION_ORCHESTRATION_INSTRUCTIONS = N9_CODE_ORCHESTRATION_INSTRUCTIONS.trim();
export const N9_EXTENSION_PULL_REQUEST_INSTRUCTIONS = PULL_REQUEST_LINKING_INSTRUCTIONS;

// These tools trigger file-change approvals, bypassed by Auto-accept edits.
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

// Pi's built-in compaction.reserveTokens.
export const N9_EXTENSION_DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
// Anthropic models with fast mode (the `speed` field, no beta header); Pi's catalog lists no tiers for them.
export const PI_ANTHROPIC_FAST_MODE_MODELS = [
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-opus-5-5",
] as const;
export const N9_EXTENSION_ANTHROPIC_FAST_MODE_MODELS = new Set<string>(
  PI_ANTHROPIC_FAST_MODE_MODELS,
);

export const N9_EXTENSION_SKILL_MENTION_PATTERN = new RegExp(
  String.raw`(?<=(?:^|\s|${SCRIPT_PUNCTUATION.source})[*~]*)\p{Sc}((?:(?!${SCRIPT_PUNCTUATION.source})\S)+)`,
  "gu",
);
export const N9_EXTENSION_SKILL_TRAILING_PUNCTUATION = new Set(SKILL_TRAILING_PUNCTUATION);
export const N9_EXTENSION_CURRENCY_NAME_PATTERN = /^[0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?$/;

/**
 * Ends the title of an N9 approval that Full access would not ask for; the adapter removes it.
 * An extension prompt without it always waits for the person.
 */
export const N9_FULL_ACCESS_SKIPS_MARK = " [n9:full-access-skips]";

export type N9ExtensionRuntimeMode =
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export function n9ExtensionEnv(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

/** N9 Harness 权限扩展成功注册后写入的进程内标记；未写入时基础扩展必须继续审批。 */
export const N9_PERMISSIONS_ACTIVE_GLOBAL = "__n9HarnessPermissionsActive";

/**
 * 基础扩展在本轮 `session_before_compact` 接受了 N9 预制压缩时置真。
 * 压缩绑定后于基础扩展执行，据此让路，避免覆盖 N9 已付模型调用生成的摘要。
 */
export const N9_PREPARED_COMPACTION_USED_GLOBAL = "__n9PreparedCompactionUsedThisEmit";

export function n9HarnessPermissionsLoaded(): boolean {
  return (globalThis as Record<string, unknown>)[N9_PERMISSIONS_ACTIVE_GLOBAL] === true;
}
