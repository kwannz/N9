// 职责：审批按钮作用域的纯逻辑映射：把决策选项归纳为单次、会话或工作区规则，并生成静态说明。
// 边界：只处理 ProviderApprovalOption 与可选请求类型；不执行审批、不读全局状态。
// 不变量：同一组决策选项的作用域排序固定；未知选项不会丢失已有作用域提示。
import type { ProviderApprovalOption, ProviderRequestKind } from "@t4tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ApprovalScopes {
  readonly once: boolean;
  readonly session: boolean;
  readonly workspace: boolean;
}

export function approvalScopes(
  options: ReadonlyArray<Pick<ProviderApprovalOption, "decision">>,
): ApprovalScopes {
  let once = false;
  let session = false;
  let workspace = false;
  for (const option of options) {
    if (option.decision === "accept") once = true;
    else if (option.decision === "acceptForSession") session = true;
    else if (option.decision === "acceptAlways") workspace = true;
  }
  return { once, session, workspace };
}

/** Static scope caption: request kind plus the scopes its approval options grant. */
export function approvalScopeCaption(
  options: ReadonlyArray<Pick<ProviderApprovalOption, "decision">>,
  resolve: MessageResolver = m,
  requestKind?: ProviderRequestKind,
): string | null {
  const scopes = approvalScopes(options);
  const parts: string[] = [];
  if (requestKind === "command") parts.push(resolve(msg("Command")));
  else if (requestKind === "file-change" || requestKind === "file-read")
    parts.push(resolve(msg("Workspace")));
  else if (requestKind === "permission") parts.push(resolve(msg("App permission")));
  else if (requestKind === "mcp-elicitation") parts.push(resolve(msg("App access")));
  if (scopes.once) parts.push(resolve(msg("Once")));
  if (scopes.session) parts.push(resolve(msg("Session")));
  if (scopes.workspace) parts.push(resolve(msg("Workspace rule")));
  if (parts.length === 0) return null;
  return resolve(msg`Scope: ${{ scopes: parts.join(" · ") }}`);
}
