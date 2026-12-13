// 职责：普通人类聊天消息的自动路由：显式命令优先，否则一次分类；合法流程走服务端富化启动，
// direct 走普通回合，两次非法输入停下问人。
// 边界：只做决策与编排；分类器、启动管线与消息落库由调用方注入（生产见 ws.ts）。
// 不变量：同一 commandId 不重复分类；非法分类绝不猜流程，也不把原文当普通回合偷偷发出去。

import { CommandId, type OrchestrationV2Command, type ThreadId } from "@t4tools/contracts";
import { isSlashCommand } from "@t4tools/shared/composerTrigger";
import * as Effect from "effect/Effect";

import type { ProcessClassifier } from "./classifier.ts";
import {
  PROCESS_COMMANDS,
  type ProcessRoute,
  playbookNameFor,
  routeAskHuman,
  routeExplicitCommand,
  routeReadAttempt,
} from "./router.ts";

/** 路由只读这几项设置；processModeByThread 缺省时跟 processModeDefault。 */
export interface AutoRouteSettings {
  readonly processModeDefault: boolean;
  readonly processModeByThread: Readonly<Record<string, boolean>>;
  readonly workflowsEnabled: boolean;
}

export interface AutoRouteThread {
  /** Ultracode 画像活跃时 direct 不是合法路由。 */
  readonly avoidDirect: boolean;
}

export type AutoRouteOutcome =
  | { readonly kind: "dispatch" }
  | {
      readonly kind: "started";
      readonly route: ProcessRoute;
      readonly workflow: string;
      readonly runId: string;
      readonly sequence: number;
    }
  | { readonly kind: "asked"; readonly sequence: number }
  | { readonly kind: "already-handled"; readonly sequence: number };

export interface StartProcessInput {
  readonly workflow: string;
  readonly task: string;
  readonly threadId: ThreadId;
  readonly idempotencyKey: string;
}

export interface PostNoticeInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly text: string;
}

export interface AutoRouteDeps<E> {
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly workflowStarted: (
    workflows: ReadonlyArray<string>,
    idempotencyKey: string,
  ) => Effect.Effect<boolean>;
  readonly settings: Effect.Effect<AutoRouteSettings | null>;
  readonly classifier: (threadId: ThreadId) => Effect.Effect<ProcessClassifier | null>;
  readonly thread: (threadId: ThreadId) => Effect.Effect<AutoRouteThread | null>;
  readonly activeProcessRun: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly latestSequence: Effect.Effect<number>;
  readonly startProcess: (
    input: StartProcessInput,
  ) => Effect.Effect<
    | { readonly kind: "started"; readonly runId: string }
    | { readonly kind: "refused"; readonly reason: string },
    E
  >;
  readonly postNotice: (input: PostNoticeInput) => Effect.Effect<{ readonly sequence: number }, E>;
}

/** 线程级流程模式：显式覆盖优先，否则跟设置默认值（D7：默认开启）。 */
const processModeForThread = (
  settings: Pick<AutoRouteSettings, "processModeDefault" | "processModeByThread">,
  threadId: string,
): boolean =>
  Object.hasOwn(settings.processModeByThread, threadId)
    ? (settings.processModeByThread[threadId] ?? settings.processModeDefault)
    : settings.processModeDefault;

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/**
 * 只有普通的人类聊天回合才分类。显式命令、附件/上下文（会随普通回合送给模型，流程载荷
 * 带不走）、steer、服务端续跑与旁路消息都不碰。
 */
const isAutoRouteCandidate = (
  command: OrchestrationV2Command,
  settings: AutoRouteSettings,
): command is MessageDispatch => {
  if (command.type !== "message.dispatch") return false;
  if (command.createdBy !== "user") return false;
  if (command.creationSource !== "web" && command.creationSource !== "mobile") return false;
  if (command.guestMessageId !== undefined) return false;
  if (command.scheduledTaskId !== undefined) return false;
  if (command.senderThreadId !== undefined) return false;
  if (command.linkedSender !== undefined) return false;
  if (command.notification !== undefined) return false;
  if (command.deliveryIntent === "steer") return false;
  if (command.steerFollowUpOfRunId !== undefined) return false;
  if (command.dispatchMode.type === "steer_active") return false;
  // A deferred start waits for a release; it is not an ordinary message the person sent now.
  if (command.dispatchMode.type === "defer_start") return false;
  if (command.freshContext === true) return false;
  if (command.outputSchema !== undefined) return false;
  // 附件与 composer 上下文只有普通回合能带给模型；流程任务只有文本，不能静默丢掉它们。
  if (command.attachments.length > 0) return false;
  if (command.context !== undefined) return false;
  if (command.text.trim() === "") return false;
  // 所有斜杠命令（流程命令与 provider 自带命令）都保持原样。
  if (isSlashCommand(command)) return false;
  if (!settings.workflowsEnabled) return false;
  return processModeForThread(settings, command.threadId);
};

/** 两次非法分类后给用户的短消息；只列可执行的流程命令。 */
const askHumanNotice = (): string =>
  [
    "Process mode could not route this message to a process.",
    `Pick a process by sending the task again with one of: ${PROCESS_COMMANDS.map((entry) => entry.command).join(", ")}.`,
  ].join(" ");

const noticeCommandId = (commandId: CommandId): CommandId =>
  CommandId.make(`process-notice:${commandId}`);

const processKey = (commandId: CommandId): string => `process:${commandId}`;

/** 一次命令最多启动其中一个；回执按 (workflow, key) 建索引，逐个点查即可。 */
const PROCESS_WORKFLOWS: ReadonlyArray<string> = PROCESS_COMMANDS.flatMap((entry) => {
  const workflow = playbookNameFor(entry.route);
  return workflow === undefined ? [] : [workflow];
});

/**
 * 分类与路由。`classifier` 为 null（没有 judgment 模型或没有可用 T4 Harness 端点）时普通回合；
 * 分类调用本身失败（provider/网络错误）也普通回合——路由是增强，不能扣住人的消息；
 * 只有拿到两次可读但非法的答案才停下问人。
 */
export const autoRouteMessage = Effect.fn("process.autoRouteMessage")(function* <E>(
  command: OrchestrationV2Command,
  deps: AutoRouteDeps<E>,
): Effect.fn.Return<AutoRouteOutcome, E> {
  // 其他编排命令不读设置、不碰路由。
  if (command.type !== "message.dispatch") return { kind: "dispatch" } as const;
  const settings = yield* deps.settings;
  if (settings === null || !isAutoRouteCandidate(command, settings)) {
    return { kind: "dispatch" } as const;
  }
  // 回执与工作流键是既有的幂等凭据：普通回合或问人已处理过时不再分类。
  if (yield* deps.hasReceipt(command.commandId)) return { kind: "dispatch" } as const;
  if (yield* deps.workflowStarted(PROCESS_WORKFLOWS, processKey(command.commandId))) {
    return { kind: "already-handled", sequence: yield* deps.latestSequence } as const;
  }
  if (yield* deps.hasReceipt(noticeCommandId(command.commandId))) {
    return { kind: "already-handled", sequence: yield* deps.latestSequence } as const;
  }
  const classifier = yield* deps.classifier(command.threadId);
  if (classifier === null) return { kind: "dispatch" } as const;
  // 同一线程同时只跑一个流程；运行中的流程消息是后续交谈，不该再起一个。
  if (yield* deps.activeProcessRun(command.threadId)) return { kind: "dispatch" } as const;

  const thread = yield* deps.thread(command.threadId);
  if (thread === null) return { kind: "dispatch" } as const;
  const options = { avoidDirect: thread.avoidDirect };
  const task = command.text.trim();
  const explicit = routeExplicitCommand(task, options);
  if (explicit !== undefined) return { kind: "dispatch" } as const;

  let providerFailed = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = yield* classifier.classify(task).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch(() => {
        providerFailed = true;
        return Effect.succeed({ ok: false as const, value: undefined });
      }),
    );
    if (!raw.ok) break;
    const decision = routeReadAttempt(task, raw.value, options, attempt === 1);
    if (decision === undefined) continue;
    if (decision.kind !== "classified") return { kind: "dispatch" } as const;
    // direct（含 Ultracode 下第二次仍取 direct）是合法路由：普通回合照常收到消息。
    if (decision.route === "direct") return { kind: "dispatch" } as const;
    const workflow = playbookNameFor(decision.route);
    if (workflow === undefined) return { kind: "dispatch" } as const;
    const started = yield* deps.startProcess({
      workflow,
      task,
      threadId: command.threadId,
      idempotencyKey: processKey(command.commandId),
    });
    if (started.kind === "refused") {
      // 准入或线程条件不允许流程；人的消息仍然要得到回答。
      return { kind: "dispatch" } as const;
    }
    return {
      kind: "started",
      route: decision.route,
      workflow,
      runId: started.runId,
      sequence: yield* deps.latestSequence,
    } as const;
  }
  if (providerFailed) return { kind: "dispatch" } as const;

  // 两次都拿到答案但都不在枚举内：不猜、不发原文，问人。
  const notice = yield* deps.postNotice({
    commandId: noticeCommandId(command.commandId),
    threadId: command.threadId,
    title: "Process mode could not route this message",
    text: `${askHumanNotice()} ${routeAskHuman(task, options).reason}`,
  });
  return { kind: "asked", sequence: notice.sequence } as const;
});
