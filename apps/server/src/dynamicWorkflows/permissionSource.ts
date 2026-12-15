// 职责：判断哪些消息由人从客户端亲手输入，并据此合成动态 workflow 的发起许可（I35）。
// 边界：只读消息来源字段；不解析代码围栏，许可合成与关键词解析由 permission.ts 负责。
// 不变量：定时任务、webhook、客人转发、其他 agent 投递、委派完成、handoff、转入评论与系统唤醒
//           一律不算人类输入；回合中追加的 steer 消息与发起消息走同一条来源与关键词规则。

import type {
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@n9tools/contracts";

import type { WorkflowPermission } from "./permission.ts";
import { keywordPermission } from "./permission.ts";

/** 兼容旧式 `effort: "ultracode"`；存在显式 `ultracode` 选项时以它为准，字符串 `"true"` 与缺失都不算开启。 */
export function ultracodeOptionSelected(
  selection: Pick<ModelSelection, "options"> | null | undefined,
): boolean {
  const options = selection?.options;
  const explicit = options?.find((option) => option.id === "ultracode");
  if (explicit !== undefined) return explicit.value === true;
  return options?.some((option) => option.id === "effort" && option.value === "ultracode") ?? false;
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
  /** 回合中追加的用户消息；steer 与 promoted_queued_to_steer 与发起消息一样由人输入。 */
  readonly inputIntent?:
    | "turn_start"
    | "queued_turn"
    | "steer"
    | "promoted_queued_to_steer"
    | undefined;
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

/** 参与许可判定的一条人类消息：发起消息，或回合中追加的 steer 消息。 */
export interface WorkflowPermissionCandidate {
  readonly message: HumanMessageFields;
  readonly text: string;
}

/**
 * 合成一组消息的许可：先排除全部非人类来源并开启 Labs；Ultracode 常设只要有一条人类消息就生效，
 * 否则任一条人类消息正文里的关键词生效。把 steer 消息一起传进来即可覆盖回合中追加的请求。
 */
export function messagesWorkflowPermission(input: {
  readonly messages: ReadonlyArray<WorkflowPermissionCandidate>;
  readonly workflowsEnabled: boolean;
  readonly keywordEnabled: boolean;
  readonly ultracode: boolean;
}): WorkflowPermission | undefined {
  if (!input.workflowsEnabled) return undefined;
  const human = input.messages.filter((candidate) => isHumanAuthoredMessage(candidate.message));
  if (human.length === 0) return undefined;
  if (input.ultracode) return { granted: true, source: "ultracode" };
  for (const candidate of human) {
    const permission = keywordPermission({
      text: candidate.text,
      keywordEnabled: input.keywordEnabled,
    });
    if (permission !== undefined) return permission;
  }
  return undefined;
}

/**
 * 一条消息（外加可选的 steer 消息）的许可。`steer` 的每个候选用与发起消息相同的来源过滤，
 * 因此客人的 steer、agent 投递的 steer 仍不能置位。
 */
export function messageWorkflowPermission(input: {
  readonly message: HumanMessageFields;
  readonly text: string;
  readonly steer?: ReadonlyArray<WorkflowPermissionCandidate> | undefined;
  readonly workflowsEnabled: boolean;
  readonly keywordEnabled: boolean;
  readonly ultracode: boolean;
}): WorkflowPermission | undefined {
  return messagesWorkflowPermission({
    messages: [{ message: input.message, text: input.text }, ...(input.steer ?? [])],
    workflowsEnabled: input.workflowsEnabled,
    keywordEnabled: input.keywordEnabled,
    ultracode: input.ultracode,
  });
}

/** 回合中追加的人工输入意图；`turn_start` 与 `queued_turn` 是发起消息，不算 steer。 */
const STEER_INPUT_INTENTS: ReadonlySet<string> = new Set(["steer", "promoted_queued_to_steer"]);

/**
 * 从一轮的 turn item 里挑出 steer 候选：只认两种人工追加意图，按 messageId 去重，
 * 并排除本次真正投递的发起消息（它已单独参与判定，重复只会放宽来源过滤）。
 */
export function steerWorkflowPermissionCandidates(input: {
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly providerMessageId: string;
}): ReadonlyArray<WorkflowPermissionCandidate> {
  const seen = new Set<string>();
  const candidates: Array<WorkflowPermissionCandidate> = [];
  for (const item of input.turnItems) {
    if (item.type !== "user_message") continue;
    if (!STEER_INPUT_INTENTS.has(item.inputIntent)) continue;
    if (item.messageId === input.providerMessageId) continue;
    if (seen.has(item.messageId)) continue;
    seen.add(item.messageId);
    candidates.push({ message: item, text: item.text });
  }
  return candidates;
}

const priorContinuationRunId = (
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId" | "restartContinuationOfRunId">,
): string | undefined => run.manualContinuationOfRunId ?? run.restartContinuationOfRunId;

export type ContinuationRunFields = Pick<
  OrchestrationV2Run,
  "id" | "manualContinuationOfRunId" | "restartContinuationOfRunId"
>;

/**
 * 沿手动/重启续跑链向上追溯先序 run，供读取同一请求链上的人工 steer。
 * 防环，缺链或表中查不到时停止；返回顺序由近到远。
 */
export function continuationRunIds(
  runs: ReadonlyArray<ContinuationRunFields>,
  current: ContinuationRunFields,
): ReadonlyArray<OrchestrationV2Run["id"]> {
  const byId = new Map(runs.map((run) => [run.id as string, run]));
  const visited = new Set<string>([current.id]);
  const chain: Array<OrchestrationV2Run["id"]> = [];
  let next = priorContinuationRunId(current);
  while (next !== undefined && !visited.has(next)) {
    visited.add(next);
    const run = byId.get(next);
    if (run === undefined) break;
    chain.push(run.id);
    next = priorContinuationRunId(run);
  }
  return chain;
}
