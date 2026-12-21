// 职责：普通人类聊天消息的自动路由与显式流程命令拦截：先处理 8 条显式命令，否则一次分类；
// 合法流程走服务端富化启动并回执通知，空工作区确定性路由 greenfield，禁止静默 direct 逃逸。
// 边界：只做决策与编排；分类器、启动管线与消息落库由调用方注入（生产见 ws.ts）。
// 不变量：同一 commandId 不重复分类或启动；非法分类绝不猜流程；自动路由走不通时带通知降级为普通回合，不吞输入。

import {
  CommandId,
  type ChatAttachment,
  MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  type ThreadId,
} from "@n9tools/contracts";
import { isSlashCommand } from "@n9tools/shared/composerTrigger";
import * as Effect from "effect/Effect";

import type { ProcessClassifier } from "./classifier.ts";
import {
  PROCESS_COMMANDS,
  type CommandMatch,
  type ProcessRoute,
  parseProcessCommand,
  playbookNameFor,
  routeAskHuman,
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
  readonly isScratchProject?: boolean;
  readonly workspaceState?: "empty" | "template" | "established";
}

export type AutoRouteOutcome =
  | {
      readonly kind: "dispatch";
      /** Run once the ordinary turn was accepted, so a fallback notice never claims a failed send. */
      readonly afterDispatch?: Effect.Effect<void>;
    }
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

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export interface InitialLaunchDispatchInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly messageId?: MessageDispatch["messageId"];
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
  readonly modelSelection?: NonNullable<MessageDispatch["modelSelection"]>;
  readonly createdBy?: MessageDispatch["createdBy"];
  readonly creationSource?: MessageDispatch["creationSource"];
}

/** 线程级流程模式：显式覆盖优先，否则跟设置默认值（D7：默认开启）。 */
const processModeForThread = (
  settings: Pick<AutoRouteSettings, "processModeDefault" | "processModeByThread">,
  threadId: string,
): boolean =>
  Object.hasOwn(settings.processModeByThread, threadId)
    ? (settings.processModeByThread[threadId] ?? settings.processModeDefault)
    : settings.processModeDefault;

/** 只有普通的人类聊天回合才进入自动路由；旁路、续跑、steer 与代理消息都不碰。 */
export const isOrdinaryHumanDispatch = (
  command: OrchestrationV2Command,
): command is MessageDispatch => {
  if (command.type !== "message.dispatch") return false;
  if (command.createdBy !== "user") return false;
  if (command.creationSource !== "web" && command.creationSource !== "mobile") return false;
  if (command.guestMessageId !== undefined) return false;
  if (command.scheduledTaskId !== undefined) return false;
  if (command.senderThreadId !== undefined) return false;
  if (command.linkedSender !== undefined) return false;
  if (command.notification !== undefined) return false;
  if (command.steerFollowUpOfRunId !== undefined) return false;
  if (command.outputSchema !== undefined) return false;
  if (command.deliveryIntent === "steer") return false;
  if (command.dispatchMode.type === "steer_active") return false;
  if (command.dispatchMode.type === "defer_start") return false;
  if (command.freshContext === true) return false;
  return true;
};

const readRecordString = (record: Record<string, unknown>, key: string): string => {
  const value = record[key];
  return typeof value === "string" ? value : "";
};

const readRecordText = (record: Record<string, unknown>, key: string): string => {
  const value = record[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
};

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  try {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  } catch {
    return String(value);
  }
};

const formatContextRecord = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const kind = readRecordString(record, "kind") || "unknown";
  const label = readRecordString(record, "label");
  const contextId = readRecordString(record, "contextId");
  const prefix = [
    `- [${kind}]`,
    label === "" ? "" : ` ${label}`,
    contextId === "" ? "" : ` (${contextId})`,
  ].join("");
  switch (kind) {
    case "mention":
      return `${prefix}: ${readRecordString(record, "path")}`;
    case "skill":
      return `${prefix}: ${readRecordString(record, "name")}`;
    case "terminal":
      return `${prefix}: ${readRecordString(record, "terminalLabel")} (${readRecordText(record, "lineStart")}-${readRecordText(record, "lineEnd")})\n${readRecordString(record, "text")}`;
    case "review-comment": {
      const text = readRecordString(record, "text");
      const diff = readRecordString(record, "diff");
      return `${prefix}: ${readRecordString(record, "filePath")} ${readRecordString(record, "rangeLabel")}\n${text}${diff === "" ? "" : `\nDiff:\n${diff}`}`;
    }
    case "element": {
      const component = readRecordString(record, "componentName");
      const tag = readRecordString(record, "tagName");
      const title = readRecordString(record, "pageTitle");
      const url = readRecordString(record, "pageUrl");
      return `${prefix}: ${component === "" ? tag : component} on ${title === "" ? url : title} (${url}) ${readRecordString(record, "selector")}`;
    }
    case "preview-annotation":
      return `${prefix}: ${readRecordString(record, "comment")} (${readRecordString(record, "targetSummary")} on ${readRecordString(record, "pageUrl")})`;
    case "thread":
      return `${prefix}: thread ${readRecordString(record, "threadId")} in environment ${readRecordString(record, "environmentId")} (${readRecordString(record, "title")})`;
    case "environment":
      return `${prefix}: environment ${readRecordString(record, "environmentId")}`;
    case "response": {
      const citation = record.citation as Record<string, unknown> | undefined;
      const snippet =
        citation !== undefined && typeof citation === "object"
          ? readRecordString(citation, "text")
          : "";
      const where =
        citation !== undefined && typeof citation === "object"
          ? ` (thread ${readRecordString(citation, "threadId")}, message ${readRecordString(citation, "messageId")})`
          : "";
      return `${prefix}: response ${readRecordString(record, "itemId")}${where}${snippet === "" ? "" : `: ${snippet}`}`;
    }
    case "file":
    case "image": {
      const name = readRecordString(record, "name");
      const mimeType = readRecordString(record, "mimeType");
      const sizeBytes = readRecordText(record, "sizeBytes");
      const attachmentId = readRecordString(record, "attachmentId");
      return `${prefix}: ${name} (${mimeType}, ${sizeBytes} bytes, attachment ${attachmentId})`;
    }
    default:
      return `${prefix}: ${stableJson(record.payload)}`;
  }
};

const CONTEXT_HEADER = "Attached context:\n";

/** 把 composer 上下文确定性序列化成流程任务可读的文本段落；空记录返回空串。 */
export const formatMessageContextForProcess = (
  context: OrchestrationMessageContext | undefined,
): string => {
  const records = context?.records;
  if (!Array.isArray(records) || records.length === 0) return "";
  const lines = records
    .map(formatContextRecord)
    .filter((line): line is string => line !== undefined && line !== "");
  return lines.length === 0 ? "" : `${CONTEXT_HEADER}${lines.join("\n")}`;
};

/** 流程任务里用户亲手写的部分：去掉 `appendProcessContext` 附上的上下文，只供聊天展示。 */
export const personTaskOf = (task: string): string => {
  const context = task.lastIndexOf(`\n\n${CONTEXT_HEADER}- [`);
  return context === -1 ? task : task.slice(0, context);
};

export const appendProcessContext = (
  task: string,
  context: OrchestrationMessageContext | undefined,
): string => {
  const formatted = formatMessageContextForProcess(context);
  if (formatted === "") return task;
  return task === "" ? formatted : `${task}\n\n${formatted}`;
};

/** 草稿首条消息与普通消息共享同一路由入口，避免启动路径绕过显式命令与自动路由。 */
export const makeInitialLaunchDispatchCommand = (
  input: InitialLaunchDispatchInput,
): MessageDispatch => ({
  type: "message.dispatch",
  commandId: input.commandId,
  threadId: input.threadId,
  messageId: input.messageId ?? MessageId.make(`launch-msg:${input.commandId}`),
  text: input.text,
  attachments: [...(input.attachments ?? [])],
  createdBy: input.createdBy ?? "user",
  creationSource: input.creationSource ?? "web",
  dispatchMode: { type: "start_immediately" },
  ...(input.context === undefined ? {} : { context: input.context }),
  ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
});

/** 两次非法分类后给用户的短消息；只列可执行的流程命令。 */
const unroutedNoticeText = (reason: string): string =>
  [
    "Process mode could not route this message to a process, so it was sent as an ordinary message.",
    reason,
    `To start a process, send the task again with one of: ${PROCESS_COMMANDS.map((entry) => entry.command).join(", ")}.`,
  ].join(" ");

const noticeCommandId = (commandId: CommandId): CommandId =>
  CommandId.make(`process-notice:${commandId}`);

// 不计入 hasHandledReceipt：通知落库后若普通回合未写成，重试仍要把消息发出去。
const fallbackNoticeCommandId = (commandId: CommandId): CommandId =>
  CommandId.make(`process-fallback-notice:${commandId}`);

const kickoffCommandId = (commandId: CommandId): CommandId =>
  CommandId.make(`process-kickoff:${commandId}`);

const processKey = (commandId: CommandId): string => `process:${commandId}`;

/** 一次命令最多启动其中一个；回执按 (workflow, key) 建索引，逐个点查即可。 */
const PROCESS_WORKFLOWS: ReadonlyArray<string> = PROCESS_COMMANDS.flatMap((entry) => {
  const workflow = playbookNameFor(entry.route);
  return workflow === undefined ? [] : [workflow];
});

const TASK_SUMMARY_MAX_CHARS = 240;

const taskSummary = (task: string): string => {
  const normalized = task.replace(/\s+/gu, " ").trim();
  return normalized.length <= TASK_SUMMARY_MAX_CHARS
    ? normalized
    : `${normalized.slice(0, TASK_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
};

const kickoffNoticeText = (task: string): string => `Task: ${taskSummary(task)}`;

const attachmentsNoticeText = (): string =>
  "Process mode does not carry binary attachments into isolated sub-phases. Switch `Process mode: off` in the thread header to send attachments, or describe the task in text.";

const classifierUnavailableNoticeText = (): string =>
  "Process mode could not classify this message because no text classification model is available, so it was sent as an ordinary message. To start a process, send an explicit process command such as `/greenfield`.";

const classifierFailedNoticeText = (): string =>
  "Process mode could not classify this message because the classification request failed, so it was sent as an ordinary message. To start a process, send an explicit process command such as `/greenfield`.";

const refusedNoticeText = (reason: string): string => `Process could not start: ${reason}`;

const refusedFallbackNoticeText = (reason: string): string =>
  `Process could not start: ${reason} The message was sent as an ordinary message.`;

const postProcessNotice = <E>(
  deps: AutoRouteDeps<E>,
  command: MessageDispatch,
  title: string,
  text: string,
  commandId: CommandId = noticeCommandId(command.commandId),
) =>
  deps.postNotice({
    commandId,
    threadId: command.threadId,
    title,
    text,
  });

/** 自动路由走不通时的出口：发通知但照常投递，用户输入不能丢；通知失败不挡投递。 */
const dispatchWithNotice = <E>(
  deps: AutoRouteDeps<E>,
  command: MessageDispatch,
  title: string,
  text: string,
) =>
  Effect.succeed({
    kind: "dispatch",
    afterDispatch: Effect.suspend(() =>
      postProcessNotice(deps, command, title, text, fallbackNoticeCommandId(command.commandId)),
    ).pipe(Effect.ignore),
  } as const);

const hasHandledReceipt = Effect.fn("process.hasHandledReceipt")(function* <E>(
  command: MessageDispatch,
  deps: AutoRouteDeps<E>,
): Effect.fn.Return<"dispatch" | "already-handled" | undefined> {
  if (yield* deps.hasReceipt(command.commandId)) return "dispatch" as const;
  if (yield* deps.workflowStarted(PROCESS_WORKFLOWS, processKey(command.commandId))) {
    return "already-handled" as const;
  }
  if (
    (yield* deps.hasReceipt(noticeCommandId(command.commandId))) ||
    (yield* deps.hasReceipt(kickoffCommandId(command.commandId)))
  ) {
    return "already-handled" as const;
  }
  return undefined;
});

const startAndReport = Effect.fn("process.startAndReport")(function* <E>(
  command: MessageDispatch,
  deps: AutoRouteDeps<E>,
  route: ProcessRoute,
  workflow: string,
  task: string,
  onRefused: "ask" | "dispatch",
): Effect.fn.Return<AutoRouteOutcome, E> {
  const started = yield* deps.startProcess({
    workflow,
    task,
    threadId: command.threadId,
    idempotencyKey: processKey(command.commandId),
  });
  if (started.kind === "refused") {
    if (onRefused === "dispatch") {
      return yield* dispatchWithNotice(
        deps,
        command,
        "Process could not start",
        refusedFallbackNoticeText(started.reason),
      );
    }
    const notice = yield* postProcessNotice(
      deps,
      command,
      "Process could not start",
      refusedNoticeText(started.reason),
    );
    return { kind: "asked", sequence: notice.sequence } as const;
  }
  const kickoff = yield* postProcessNotice(
    deps,
    command,
    `Started ${workflow}`,
    kickoffNoticeText(task),
    kickoffCommandId(command.commandId),
  );
  return {
    kind: "started",
    route,
    workflow,
    runId: started.runId,
    sequence: kickoff.sequence,
  } as const;
});

const routeExplicit = Effect.fn("process.routeExplicit")(function* <E>(
  command: MessageDispatch,
  explicit: CommandMatch,
  deps: AutoRouteDeps<E>,
): Effect.fn.Return<AutoRouteOutcome, E> {
  const receipt = yield* hasHandledReceipt(command, deps);
  if (receipt === "dispatch") return { kind: "dispatch" } as const;
  if (receipt === "already-handled") {
    return { kind: "already-handled", sequence: yield* deps.latestSequence } as const;
  }
  if (yield* deps.activeProcessRun(command.threadId)) {
    const notice = yield* postProcessNotice(
      deps,
      command,
      "Process already running",
      "This thread already has a running process. Finish or stop it before starting another process command.",
    );
    return { kind: "asked", sequence: notice.sequence } as const;
  }
  if (explicit.task === "") {
    const notice = yield* postProcessNotice(
      deps,
      command,
      "Process command needs a task",
      `Add a task description after ${explicit.command}, for example \`${explicit.command} fix the checkout loop\`.`,
    );
    return { kind: "asked", sequence: notice.sequence } as const;
  }
  if (command.attachments.length > 0) {
    const notice = yield* postProcessNotice(
      deps,
      command,
      "Attachments are not supported in process mode",
      attachmentsNoticeText(),
    );
    return { kind: "asked", sequence: notice.sequence } as const;
  }
  const workflow = playbookNameFor(explicit.route);
  if (workflow === undefined) return { kind: "dispatch" } as const;
  const task = appendProcessContext(explicit.task, command.context);
  return yield* startAndReport(command, deps, explicit.route, workflow, task, "ask");
});

/**
 * 自动路由入口。显式流程命令绕过流程模式/Scratch/分类器直接启动；普通消息在流程模式下
 * 禁止静默 direct：空工作区直接 greenfield；分类不可用/失败、两次非法或 direct 答案、
 * 准入拒绝都发通知后按普通回合投递，用户输入不能丢。
 */
export const autoRouteMessage = Effect.fn("process.autoRouteMessage")(function* <E>(
  command: OrchestrationV2Command,
  deps: AutoRouteDeps<E>,
): Effect.fn.Return<AutoRouteOutcome, E> {
  // 其他编排命令与非普通人类消息不读设置、不碰路由。
  if (command.type !== "message.dispatch") return { kind: "dispatch" } as const;
  if (!isOrdinaryHumanDispatch(command)) return { kind: "dispatch" } as const;
  const settings = yield* deps.settings;
  if (settings === null || settings.workflowsEnabled !== true) {
    return { kind: "dispatch" } as const;
  }

  const explicit = parseProcessCommand(command.text);
  if (explicit !== undefined) return yield* routeExplicit(command, explicit, deps);

  if (isSlashCommand(command)) return { kind: "dispatch" } as const;
  if (!processModeForThread(settings, command.threadId)) return { kind: "dispatch" } as const;
  if (command.attachments.length === 0 && command.text.trim() === "") {
    return { kind: "dispatch" } as const;
  }

  const receipt = yield* hasHandledReceipt(command, deps);
  if (receipt === "dispatch") return { kind: "dispatch" } as const;
  if (receipt === "already-handled") {
    return { kind: "already-handled", sequence: yield* deps.latestSequence } as const;
  }
  // 同一线程同时只跑一个流程；运行中的流程消息是后续交谈，不该再起一个。
  if (yield* deps.activeProcessRun(command.threadId)) return { kind: "dispatch" } as const;

  const thread = yield* deps.thread(command.threadId);
  if (thread === null || thread.isScratchProject === true) {
    return { kind: "dispatch" } as const;
  }
  if (command.attachments.length > 0) {
    const notice = yield* postProcessNotice(
      deps,
      command,
      "Attachments are not supported in process mode",
      attachmentsNoticeText(),
    );
    return { kind: "asked", sequence: notice.sequence } as const;
  }

  const task = appendProcessContext(command.text.trim(), command.context);
  if (thread.workspaceState === "empty") {
    return yield* startAndReport(
      command,
      deps,
      "greenfield",
      "process-greenfield",
      task,
      "dispatch",
    );
  }

  const classifier = yield* deps.classifier(command.threadId);
  if (classifier === null) {
    return yield* dispatchWithNotice(
      deps,
      command,
      "Process mode needs a text classifier",
      classifierUnavailableNoticeText(),
    );
  }
  const classifyTask =
    thread.workspaceState === "template"
      ? `[Workspace state: newly created template project; prefer greenfield for 0-to-1 requests]\n\n${task}`
      : task;
  const options = { avoidDirect: thread.avoidDirect, disallowDirect: true };
  let providerFailed = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = yield* classifier.classify(classifyTask, { disallowDirect: true }).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch(() => {
        providerFailed = true;
        return Effect.succeed({ ok: false as const, value: undefined });
      }),
    );
    if (!raw.ok) break;
    const decision = routeReadAttempt(task, raw.value, options, attempt === 1);
    if (decision === undefined) continue;
    if (decision.kind !== "classified") continue;
    if (decision.route === "direct") continue;
    const workflow = playbookNameFor(decision.route);
    if (workflow === undefined) continue;
    return yield* startAndReport(command, deps, decision.route, workflow, task, "dispatch");
  }
  if (providerFailed) {
    return yield* dispatchWithNotice(
      deps,
      command,
      "Process classification failed",
      classifierFailedNoticeText(),
    );
  }

  // 两次都是 direct 或不在枚举内：不猜流程，按普通回合投递并说明。
  return yield* dispatchWithNotice(
    deps,
    command,
    "Process mode could not route this message",
    unroutedNoticeText(routeAskHuman(task, options).reason),
  );
});
