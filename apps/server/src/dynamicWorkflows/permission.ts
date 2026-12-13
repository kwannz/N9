// 职责：判断一条人类消息是否授予动态 workflow 的发起许可（I35）；纯文本解析，不读写任何状态。
// 边界：调用方必须已确认消息由人亲手输入；定时任务、webhook、其他 agent 投递与转入评论在调用方排除。
// 不变量：反引号内联代码与围栏代码块里的关键词不算许可；关键词开关关闭时任何文本都不算。

import { hasUltracodeKeyword } from "@t4tools/shared/ultracodeKeyword";

/** 许可只来自两种来源：消息里的关键词，或线程的 Ultracode 设置（由调用方判定并常设）。 */
export type WorkflowPermissionSource = "keyword" | "ultracode";

export interface WorkflowPermission {
  readonly granted: true;
  readonly source: WorkflowPermissionSource;
}

/**
 * 关键词许可：只认正文里独立出现的 `ultracode:`；设置关闭时恒为 undefined。
 * 返回 undefined 表示这条消息没有授予许可，调用方仍可应用 Ultracode 常设许可。
 */
export function keywordPermission(input: {
  readonly text: string;
  readonly keywordEnabled: boolean;
}): WorkflowPermission | undefined {
  if (!input.keywordEnabled) return undefined;
  return hasUltracodeKeyword(input.text) ? { granted: true, source: "keyword" } : undefined;
}

/** 两条来源合成：Ultracode 常设优先（它带来更强的默认行为），否则看关键词。 */
export function workflowPermission(input: {
  readonly text: string;
  readonly keywordEnabled: boolean;
  readonly ultracode: boolean;
}): WorkflowPermission | undefined {
  if (input.ultracode) return { granted: true, source: "ultracode" };
  return keywordPermission({ text: input.text, keywordEnabled: input.keywordEnabled });
}
