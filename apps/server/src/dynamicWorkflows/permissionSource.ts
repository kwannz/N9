// 职责：判断一条消息是否由人从客户端亲手输入，只有这类消息才能携带关键词或 Ultracode 许可（I35）。
// 边界：只读消息来源字段；不解析文本、不读设置，许可合成由 permission.ts 负责。
// 不变量：定时任务、webhook 投递、客人经主人批准转发的消息、其他 agent 投递、委派完成、
//           handoff、转入评论与系统唤醒一律不算人类输入；导入历史（无 run）同样不算。

import type {
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
} from "@t4tools/contracts";

import type { WorkflowPermission } from "./permission.ts";
import { workflowPermission } from "./permission.ts";

/** 线程选择里的布尔 ultracode 选项；字符串 `"true"` 与缺失都不算开启。 */
export function ultracodeOptionSelected(
  selection: Pick<ModelSelection, "options"> | null | undefined,
): boolean {
  return (
    selection?.options?.some((option) => option.id === "ultracode" && option.value === true) ??
    false
  );
}

/** 判断所需的最小消息形状：完整消息与测试夹具都能直接传入。 */
export interface HumanMessageFields {
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly scheduledTaskId?: unknown;
  readonly senderThreadId?: unknown;
  readonly linkedSender?: unknown;
  readonly notification?: unknown;
  readonly delegatedCompletion?: unknown;
  readonly idleCompaction?: unknown;
  readonly workflowScript?: boolean | undefined;
  /** A guest's message is sent by the owner, but the words are the guest's, not the owner's. */
  readonly context?: { readonly guest?: unknown } | undefined;
  /** Imported history and imported comments are written without starting a run. */
  readonly runId?: string | null | undefined;
}

/** 不算人类输入的来源，按判定顺序返回；`human` 表示可以携带许可。 */
export type WorkflowMessageSource =
  | "human"
  | "guest"
  | "scheduled_task_or_webhook"
  | "agent"
  | "linked_agent"
  | "delegated_completion"
  | "handoff"
  | "imported_comment"
  | "system_wake";

/**
 * 消息来源判定。`scheduledTaskId` 同时覆盖定时任务与 webhook 投递；handoff 与转入评论
 * 由服务端写入（agent + server，或无 run 的历史消息）。
 */
export function workflowMessageSource(message: HumanMessageFields): WorkflowMessageSource {
  // The owner approves and sends a guest's text; the guest cannot grant a workflow permission.
  if (message.context?.guest !== undefined) return "guest";
  if (message.scheduledTaskId !== undefined) return "scheduled_task_or_webhook";
  if (message.senderThreadId !== undefined) return "agent";
  if (message.linkedSender !== undefined) return "linked_agent";
  if (message.delegatedCompletion !== undefined) return "delegated_completion";
  if (message.notification !== undefined) return "system_wake";
  if (message.idleCompaction !== undefined || message.workflowScript === true) return "system_wake";
  if (message.createdBy === "agent" && message.creationSource === "server") return "handoff";
  if (message.createdBy !== "user") return "agent";
  if (message.runId === null) return "imported_comment";
  if (message.creationSource !== "web" && message.creationSource !== "mobile") {
    return message.creationSource === "server" ? "handoff" : "agent";
  }
  return "human";
}

/** 只有人从网页或移动端亲手输入的消息才可能携带许可。 */
export function isHumanAuthoredMessage(message: HumanMessageFields): boolean {
  return workflowMessageSource(message) === "human";
}

/**
 * 合成一条消息的许可：先排除非人类来源，再要求 Labs 开启；随后 Ultracode 常设优先，
 * 否则看关键词开关与正文。
 */
export function messageWorkflowPermission(input: {
  readonly message: HumanMessageFields;
  readonly text: string;
  readonly workflowsEnabled: boolean;
  readonly keywordEnabled: boolean;
  readonly ultracode: boolean;
}): WorkflowPermission | undefined {
  if (!input.workflowsEnabled) return undefined;
  if (!isHumanAuthoredMessage(input.message)) return undefined;
  return workflowPermission({
    text: input.text,
    keywordEnabled: input.keywordEnabled,
    ultracode: input.ultracode,
  });
}
