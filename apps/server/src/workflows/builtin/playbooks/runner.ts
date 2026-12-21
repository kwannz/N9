// 职责：把 ProcessPlaybookSpec 跑成 workflow：投递阶段消息、判门禁、按阶梯升级并记录运行日志。
// 边界：只依赖 workflow 原语（agent/ask/step/store）；外部核查与人工答案经 ProcessExecutor 注入。
// 不变量：阶段投递一律 queue；只有全部门禁 VERIFIED 才前进；单席/单厂商照常裁决并标注；
// 评审缺口、噪声底内复测与用户 Stop 都交人工，绝不静默通过也绝不死锁。

import { OrchestrationV2ThreadLaunchWorkspaceStrategy, RuntimeMode } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AgentModel } from "../../WorkflowAgents.ts";
import { personTaskOf } from "../../process/autoRoute.ts";
import {
  ARENA_NO_WINNER_BRIEF,
  type ActiveUltracodeProfile,
  ULTRACODE_OPTION_ID,
  ULTRACODE_RUBRIC,
  type UltracodeArenaSummary,
  arenaHandoffBrief,
  expandFeaturePhases,
} from "../../process/ultracode.ts";
import { type AgentThread, agent, ask } from "../../workflowAgent.ts";
import { type InRun, invoke, stop, step, subject, workflow } from "../../workflow.ts";
import { RunState, store } from "../../stepServices.ts";
import {
  type EvidenceRef,
  type Gate,
  PhaseSubmission,
  type PhaseDefinition,
  type ProcessState,
  advance,
  answerHuman,
  initialState,
  pause,
  recordEvidence,
  recordVerdicts,
  resume,
} from "../../process/phase.ts";
import {
  type GateChecks,
  type GateVerdict,
  type InterrogationCheck,
  VerificationReport,
  evaluateGates,
  needsVerification,
} from "../../process/gates.ts";
import { handoffSummary, type HandoffContext } from "../../process/handoff.ts";
import { type ApprovedSpec, runClarifySpec } from "../../process/clarifySpec.ts";
import type { WorkflowStop } from "../../workflow.ts";
import { SAME_COMMAND_BRIEF } from "./briefs.ts";
import { arena as arenaWorkflow } from "../arena.ts";
import { makeWorkflowClarifyExecutor } from "../clarifyExecutor.ts";
import { interrogationCheck, interrogate as interrogateWorkflow } from "../interrogate.ts";

/** 版本固定为 1；playbook 结构变化必须升版本并保留旧版本到其运行结束。 */
const PROCESS_VERSION = 1;

/** 用户 Stop 后暂停步的第一次到达；它失败一次让运行进入暂停，恢复时才放行。 */
class ProcessPaused extends Schema.TaggedError<ProcessPaused>()("ProcessPaused", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const ModelOptionSchema = Schema.Struct({
  id: Schema.String,
  value: Schema.Union([Schema.String, Schema.Boolean]),
});

export const ProcessModelSelectionSchema = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optionalKey(Schema.Array(ModelOptionSchema)),
  supportsPlanMode: Schema.optionalKey(Schema.Boolean),
});

export const ProcessPayloadSchema = Schema.Struct({
  thread: Schema.Struct({ threadId: Schema.String }),
  /** 升级到更强模型时新建线程所在的项目；没有它就只能问人。 */
  project: Schema.optional(Schema.String),
  /** 服务端解析并准入后的需求澄清/构建模型；客户端值不能伪造。 */
  clarifierModel: Schema.optionalKey(ProcessModelSelectionSchema),
  builderModel: Schema.optionalKey(ProcessModelSelectionSchema),
  /** 项目工作区根目录；greenfield 在其上初始化与 bootstrap。 */
  workspaceRoot: Schema.optionalKey(Schema.String),
  /** 角色表解析出的更强模型；没有它就只能问人。 */
  strongerModel: Schema.optional(
    Schema.Struct({
      instanceId: Schema.String,
      model: Schema.String,
      options: Schema.optionalKey(Schema.Array(ModelOptionSchema)),
    }),
  ),
  /** 调用方批准过的项目脚本；脚本门禁只跑这些。 */
  approvedScripts: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, command: Schema.String })),
  ),
  /** 新线程的运行模式上限，跟随发起线程。 */
  runtimeMode: Schema.optional(RuntimeMode),
  /** The server stamped the thread's Ultracode selection; expand the feature phases. */
  ultracode: Schema.optional(Schema.Boolean),
  /** 对抗评审的评审者；服务端按不同驱动挑选，缺省时 interrogate 门禁落到人工。 */
  reviewers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        vendor: Schema.NonEmptyString,
        instanceId: Schema.NonEmptyString,
        model: Schema.NonEmptyString,
        options: Schema.optionalKey(Schema.Array(ModelOptionSchema)),
      }),
    ),
  ),
  /** 被评审的改动所在分支或提交；服务端从线程壳填入。 */
  baseRef: Schema.optional(Schema.NonEmptyString),
  /** 发起这次流程的用户任务；服务端从线程的最新用户消息填入。 */
  task: Schema.optional(Schema.NonEmptyString),
  /** 自动路由没有先把任务发成聊天消息，所以在目标线程首次接收时自带任务原文。 */
  taskUnposted: Schema.optional(Schema.Boolean),
  /** 换更强模型时新线程的检出；服务端按流程线程的 worktree/分支填入。 */
  workspace: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
});
export type ProcessPayload = typeof ProcessPayloadSchema.Type;

const ProcessReport = Schema.Struct({
  outcome: Schema.Literals(["completed", "stopped"]),
  playbook: Schema.String,
  phases: Schema.Array(Schema.String),
  gateRecords: Schema.Array(
    Schema.Struct({
      phase: Schema.String,
      gate: Schema.Number,
      kind: Schema.String,
      verdict: Schema.String,
      detail: Schema.optional(Schema.String),
    }),
  ),
  evidence: Schema.Array(
    Schema.Struct({
      phase: Schema.String,
      gate: Schema.Number,
      ref: Schema.Struct({
        kind: Schema.String,
        ref: Schema.String,
        note: Schema.optional(Schema.String),
      }),
    }),
  ),
  corrections: Schema.Number,
  rung: Schema.String,
});
export type ProcessReport = typeof ProcessReport.Type;

export interface ProcessPlaybookSpec {
  /** 内置定义名，例如 process-bug-fix。 */
  readonly name: string;
  readonly phases: ReadonlyArray<PhaseDefinition>;
}

/** 把 playbook 的 returns 收窄成引擎认识的公共形状；运行时仍按完整 schema 解码。 */
export const phaseReturns = <S extends Schema.Top>(
  schema: S,
): Schema.Codec<PhaseSubmission, unknown> =>
  schema as unknown as Schema.Codec<PhaseSubmission, unknown>;

/** 阶段提交的公共字段 + 该阶段自己的字段。 */
export const submission = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...PhaseSubmission.fields, ...fields });

/**
 * 阶段投递固定为 queue，对应 Pi 的 one-at-a-time：带 outputSchema 的消息由
 * `sendToThread` 强制 `queue_after_active`，因此流程步骤先于用户插话、待交结果不被抢走。
 */
export const PROCESS_DELIVERY = "queue" as const;

export interface PhaseAttemptInput {
  readonly name: string;
  readonly brief: string;
  /** 用户原话：线程第一次收到这个任务时带上，聊天里显示它而不是拼出来的指令。 */
  readonly originalTask?: string | undefined;
  readonly returns: Schema.Codec<PhaseSubmission, unknown>;
  readonly thread: AgentThread;
  /** 升级到更强模型时新建线程；否则继续 `thread`。 */
  readonly fresh:
    | {
        readonly project: string;
        readonly model: AgentModel;
        readonly runtimeMode?: RuntimeMode;
        readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy;
      }
    | undefined;
  readonly delivery: typeof PROCESS_DELIVERY;
}

export interface PhaseAttempt {
  readonly outcome: "done" | "failed";
  readonly value?: PhaseSubmission;
  readonly reason?: string;
  readonly thread: AgentThread;
}

export interface VerifyInput {
  readonly name: string;
  readonly thread: AgentThread;
  readonly brief: string;
  readonly returns: Schema.Codec<VerificationReport, unknown>;
}

/** 用户 Stop 了核查回合：不是核查失败，不能消耗纠正次数，运行必须先暂停。 */
export interface StoppedCheck {
  readonly kind: "stopped";
  readonly reason?: string;
}

const isStoppedCheck = (value: unknown): value is StoppedCheck =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly kind?: unknown }).kind === "stopped";

/** 核查回合的三种结局：报告、被用户停止、没有可用结果（缺口）。 */
export type VerifyOutcome = VerificationReport | StoppedCheck | undefined;
export type InterrogateOutcome = InterrogationCheck | StoppedCheck | undefined;

export interface HumanAskInput {
  readonly name: string;
  readonly title: string;
  readonly detail?: string;
  readonly choices: ReadonlyArray<string>;
}

/** 模型自身的选项；Ultracode 用它把开关交给流程新起的子线程。 */
export type ChildModelOptions = ReadonlyArray<{
  readonly id: string;
  readonly value: string | boolean;
}>;

export interface ReviewModelRef {
  readonly vendor: string;
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ChildModelOptions | undefined;
}

export interface InterrogateInput {
  readonly name: string;
  readonly goal: string;
  readonly baseRef: string;
  readonly reviewers: ReadonlyArray<ReviewModelRef>;
  readonly runtimeMode?: RuntimeMode | undefined;
}

export interface ArenaInput {
  readonly name: string;
  readonly task: string;
  readonly baseRef: string;
  readonly reviewers: ReadonlyArray<ReviewModelRef>;
  readonly runtimeMode?: RuntimeMode | undefined;
}

/** 阶段执行者；真实实现走 agent/ask/step，测试用脚本化假模型。 */
export interface ProcessExecutor<R = never> {
  readonly attempt: (input: PhaseAttemptInput) => Effect.Effect<PhaseAttempt, never, R>;
  /** 流程阶段前的需求澄清与规格确认；缺省时保持旧行为。 */
  readonly clarify?: (task: string) => Effect.Effect<ApprovedSpec, WorkflowStop, R>;
  readonly verify: (input: VerifyInput) => Effect.Effect<VerifyOutcome, never, R>;
  /** Ultracode 的 arena；缺省（假执行器或没有项目）时实现阶段退回单次投递。 */
  readonly arena?: (
    input: ArenaInput,
  ) => Effect.Effect<UltracodeArenaSummary | undefined, never, R>;
  readonly interrogate: (input: InterrogateInput) => Effect.Effect<InterrogateOutcome, never, R>;
  readonly decideGate: (input: HumanAskInput) => Effect.Effect<string | undefined, never, R>;
  readonly askHuman: (input: HumanAskInput) => Effect.Effect<string | undefined, never, R>;
  readonly pause: (input: {
    readonly runId: string;
    readonly phase: string;
    readonly attempt: number;
  }) => Effect.Effect<void, never, R>;
  readonly journal: (input: {
    readonly name: string;
    readonly value: unknown;
  }) => Effect.Effect<void, never, R>;
}

const isUserStop = (reason: string | undefined): boolean =>
  reason !== undefined && /turn was stopped|user stopped|interrupted/iu.test(reason);

const PauseArrival = Schema.Struct({
  arrivals: Schema.Number,
  /** 首次到达时的运行暂停数：用来判断暂停是否已经被记进运行。 */
  pauses: Schema.Number,
});
type PauseArrival = typeof PauseArrival.Type;

interface PauseDecision {
  readonly entry: PauseArrival;
  /** 这一次到达是否仍要失败并暂停运行。 */
  readonly pause: boolean;
}

/**
 * 暂停步的到达判定。首次到达必须暂停；之后只有运行暂停数比首次记录时更大
 * （暂停已写入、人已恢复）才放行。崩溃落在计数写入与暂停写入之间时暂停数没变，
 * 重放必须再次暂停，否则用户的 Stop 会被静默吞掉。
 */
export const pauseArrival = (
  previous: PauseArrival | undefined,
  runPauses: number,
): PauseDecision => {
  const entry: PauseArrival = {
    arrivals: (previous?.arrivals ?? 0) + 1,
    pauses: previous?.pauses ?? runPauses,
  };
  return { entry, pause: entry.arrivals === 1 || runPauses <= entry.pauses };
};

const readSubmission = (value: unknown): PhaseSubmission | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return typeof record.summary === "string" ? (record as PhaseSubmission) : undefined;
};

const evidenceOf = (submission: PhaseSubmission | undefined): ReadonlyArray<EvidenceRef> =>
  submission?.evidence ?? [];

/**
 * 需要人工裁决的门禁。只有“至少一席完成且有结论”的评审才算跑过；0 席、缺失或
 * INCONCLUSIVE 都是缺口，和没有评审结果一样落到人工，绝不静默通过也绝不让阶段永远卡住。
 */
const humanGates = (gates: ReadonlyArray<Gate>, interrogated: boolean): ReadonlyArray<Gate> =>
  gates.filter((gate) => gate.kind === "human" || (gate.kind === "interrogate" && !interrogated));

/**
 * 评审是否真的给出了裁决。1 席或单厂商仍可裁决（D17 只标注多样性），但 0 席、
 * 缺裁决或 INCONCLUSIVE 是缺口，必须交给人工。
 */
export const interrogationConclusive = (report: InterrogationCheck | undefined): boolean =>
  report !== undefined &&
  report.reviewers > 0 &&
  (report.verdict === "VERIFIED" || report.verdict === "NOT VERIFIED");

const gateTitle = (gate: Gate): string =>
  gate.kind === "human"
    ? gate.ask.title
    : "The interrogation did not reach a verdict. Decide this gate yourself.";

const mergeModelOptions = (
  base: ChildModelOptions | undefined,
  extra: ChildModelOptions | undefined,
): ChildModelOptions | undefined => {
  if ((base === undefined || base.length === 0) && (extra === undefined || extra.length === 0)) {
    return undefined;
  }
  if (base === undefined || base.length === 0) return extra;
  if (extra === undefined || extra.length === 0) return base;
  const merged = new Map<string, string | boolean>();
  for (const option of base) merged.set(option.id, option.value);
  for (const option of extra) merged.set(option.id, option.value);
  return [...merged].map(([id, value]) => ({ id, value }));
};

/**
 * 真实核查线程的启动参数。有项目就新起一条非作者线程（优先第二评审席的模型），
 * 不再续接刚写下阶段产物的那条线程；没有项目时调用方只能续接原线程。
 */
export const verificationLaunch = (
  payload: ProcessPayload,
):
  | {
      readonly project: string;
      readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy;
      readonly runtimeMode?: RuntimeMode;
      readonly model?: AgentModel;
    }
  | undefined => {
  if (payload.project === undefined) return undefined;
  const verifier = payload.reviewers?.[1] ?? payload.reviewers?.[0];
  const childOptions = activeUltracodeProfile(payload)?.childOptions;
  const options =
    verifier === undefined ? undefined : mergeModelOptions(verifier.options, childOptions);
  return {
    project: payload.project,
    ...(payload.workspace === undefined ? {} : { workspace: payload.workspace }),
    ...(payload.runtimeMode === undefined ? {} : { runtimeMode: payload.runtimeMode }),
    ...(verifier === undefined
      ? {}
      : {
          model: {
            instanceId: verifier.instanceId,
            model: verifier.model,
            ...(options === undefined ? {} : { options }),
          },
        }),
  };
};

/** The clarify launch derived from a playbook run: worktree roots win and investigations stay read-only. */
export const clarifySetup = (
  payload: ProcessPayload,
  spec: ProcessPlaybookSpec,
): {
  readonly workspaceRoot?: string;
  readonly writeToDisk: boolean;
  readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy;
} => {
  const workspaceRoot =
    payload.workspace?.type === "existing_worktree"
      ? payload.workspace.worktreePath
      : payload.workspaceRoot;
  return {
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    writeToDisk: spec.name !== "process-investigation",
    ...(payload.workspace === undefined ? {} : { workspace: payload.workspace }),
  };
};

export const VERIFICATION_BRIEF_PREFIX =
  "You are the verifier for one process phase. Check only the facts below; do not change the work.";

const verificationBrief = (
  phase: PhaseDefinition,
  submission: PhaseSubmission,
  approvedScripts: ReadonlyArray<{ readonly id: string; readonly command: string }>,
): string => {
  const lines = [
    VERIFICATION_BRIEF_PREFIX,
    "Return JSON with `evidence`, `reruns`, and `scripts` entries that say what you saw.",
    "",
  ];
  for (const gate of phase.gates) {
    if (gate.kind === "evidence") {
      const refs = evidenceOf(submission)
        .filter((ref) => gate.requires.includes(ref.kind))
        .map((ref) => `- ${ref.kind}: ${ref.ref}`);
      lines.push(
        `Evidence to check exists:\n${refs.length === 0 ? "- (none cited)" : refs.join("\n")}`,
      );
    }
    if (gate.kind === "rerun") {
      const command = (submission.commands ?? []).find((entry) => entry.name === gate.field);
      // 不把门禁期望的结果告诉核查方：只报实际看到的退出码，避免按期望自证。
      lines.push(
        command === undefined
          ? `No command named "${gate.field}" was submitted.`
          : `Re-run the command named "${gate.field}": ${command.command}\nReport the command you ran and its real exit code.`,
      );
    }
    if (gate.kind === "script") {
      const script = approvedScripts.find((entry) => entry.id === gate.scriptId);
      lines.push(
        script === undefined
          ? `No approved script "${gate.scriptId}" is available; report its exit code as null.`
          : `Run the approved script "${gate.scriptId}": ${script.command}`,
      );
    }
  }
  return lines.join("\n");
};

const verificationChecks = (report: VerificationReport | undefined): GateChecks =>
  report === undefined
    ? {}
    : {
        ...(report.evidence === undefined ? {} : { evidence: report.evidence }),
        ...(report.reruns === undefined ? {} : { reruns: report.reruns }),
        ...(report.scripts === undefined ? {} : { scripts: report.scripts }),
      };

/** 已通过的重跑门禁命令，按门禁字段名索引；后续 `sameAs` 门禁据此绑定同一条命令。 */
const bindVerifiedCommands = (
  bound: Map<string, string>,
  phase: PhaseDefinition,
  submission: PhaseSubmission | undefined,
  verdicts: ReadonlyArray<GateVerdict>,
) => {
  phase.gates.forEach((gate, index) => {
    if (gate.kind !== "rerun" || verdicts[index]?.verdict !== "VERIFIED") return;
    const command = (submission?.commands ?? []).find((entry) => entry.name === gate.field);
    if (command !== undefined) bound.set(gate.field, command.command);
  });
};

const sameCommandsOf = (
  phase: PhaseDefinition,
  bound: ReadonlyMap<string, string>,
): Readonly<Record<string, string>> => {
  const entries: Record<string, string> = {};
  for (const gate of phase.gates) {
    if (gate.kind !== "rerun" || gate.sameAs === undefined) continue;
    const command = bound.get(gate.sameAs);
    if (command !== undefined) entries[gate.sameAs] = command;
  }
  return entries;
};

const boundCommandNote = (
  phase: PhaseDefinition,
  bound: ReadonlyMap<string, string>,
): string | undefined => {
  const lines: Array<string> = [];
  for (const gate of phase.gates) {
    if (gate.kind !== "rerun" || gate.sameAs === undefined) continue;
    const command = bound.get(gate.sameAs);
    if (command !== undefined) lines.push(SAME_COMMAND_BRIEF(gate.sameAs, gate.field, command));
  }
  return lines.length === 0 ? undefined : lines.join("\n");
};

/** 服务端盖章的 Ultracode 画像；runner 与真实执行者都从这里取子线程要继承的选项。 */
const activeUltracodeProfile = (payload: ProcessPayload): ActiveUltracodeProfile | undefined =>
  payload.ultracode === true
    ? {
        kind: "active",
        implementation: "arena",
        verification: { gate: "interrogate", reviewers: 2 },
        route: { avoidDirect: true },
        childOptions: [{ id: ULTRACODE_OPTION_ID, value: true }],
      }
    : undefined;

const reportOf = (state: ProcessState, outcome: "completed" | "stopped"): ProcessReport => ({
  outcome,
  playbook: state.playbook,
  phases: state.phaseIds,
  gateRecords: state.records,
  evidence: state.evidence,
  corrections: state.corrections,
  rung: state.rung,
});

/** 没有项目或澄清模型时，澄清回合就在发起线程里进行（见 makeWorkflowClarifyExecutor）。 */
const clarifiesInProcessThread = (payload: ProcessPayload): boolean =>
  payload.project === undefined || payload.clarifierModel === undefined;

/**
 * 跑完一个 playbook。`attempt` 只会拿 `delivery: "queue"`，所以每个阶段消息都是
 * one-at-a-time 队列的一员；用户插话排在它之后，不改变待交结果。
 */
export const runProcess = Effect.fn("process.runProcess")(function* <R>(
  spec: ProcessPlaybookSpec,
  payload: ProcessPayload,
  runId: string,
  executor: ProcessExecutor<R>,
): Effect.fn.Return<ProcessReport, WorkflowStop, R> {
  const ultracode = activeUltracodeProfile(payload);
  const activePhases =
    ultracode === undefined ? spec.phases : expandFeaturePhases(spec.phases, ultracode);
  const childOptions = ultracode?.childOptions;
  const reviewersWithOptions = (
    reviewers: ReadonlyArray<ReviewModelRef>,
  ): ReadonlyArray<ReviewModelRef> =>
    reviewers.map((reviewer) => {
      const options = mergeModelOptions(reviewer.options, childOptions);
      return options === undefined ? reviewer : { ...reviewer, options };
    });
  const modelWithOptions = (model: AgentModel): AgentModel => {
    const options = mergeModelOptions(model.options, childOptions);
    return options === undefined ? model : { ...model, options };
  };
  const implementationPhaseIds: ReadonlySet<string> = new Set([
    "implement",
    "migrate",
    "fix",
    "build",
    "loop",
  ]);
  let state = initialState(spec.name, activePhases);
  let thread: AgentThread = { threadId: payload.thread.threadId };
  // 人工重试回到原线程与主模型；升级线程只在本轮阶梯内使用。
  const primaryThread = thread;
  let fresh:
    | {
        readonly project: string;
        readonly model: AgentModel;
        readonly runtimeMode?: RuntimeMode;
        readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy;
      }
    | undefined;
  // Only the first implementation phase opens the configured builder thread; later phases reuse it.
  let builderModelApplied = false;
  // 每个循环都递增：给核查、门禁与 journal 命名。
  let attemptNo = 0;
  // 只有真正重新投递阶段消息才递增：用户 Stop 后重跑核查不重复派发阶段。
  let phaseRound = 0;
  // 每个阶段最近一次提交。arena 需要 design 的产出；暂停后重试也不重复投递。
  const submissions = new Map<string, PhaseSubmission>();
  // 上一轮未通过的原因；纠正时附在指令后，点名要修的问题。
  let correctionNote: string | undefined;
  // 通过重跑门禁的命令；崩溃重放时试着与裁决都来自 journal，重算结果相同。
  const boundCommands = new Map<string, string>();

  const originalTask =
    payload.task === undefined || payload.task.trim() === ""
      ? undefined
      : personTaskOf(payload.task);
  // 发起线程是否已经显示过用户原话：显式消息本来就在对话里，自动路由则要靠第一条指令带上。
  let taskShown = payload.taskUnposted !== true;
  let taskContext: string | undefined;
  let approvedScripts = payload.approvedScripts;
  let specApproved = false;
  if (executor.clarify !== undefined && payload.task !== undefined && payload.task.trim() !== "") {
    const approved = yield* executor.clarify(payload.task);
    specApproved = true;
    if (clarifiesInProcessThread(payload)) taskShown = true;
    taskContext = [`Approved specification: ${approved.specPath}`, approved.specMarkdown.trim()]
      .filter((part) => part !== "")
      .join("\n\n");
    if (
      (payload.approvedScripts === undefined || payload.approvedScripts.length === 0) &&
      approved.proposedScripts.length > 0
    ) {
      approvedScripts = approved.proposedScripts;
    }
  }

  // 记下暂停状态，再让一次性失败的暂停步把运行挂起；只有恢复后才会继续。
  const pauseForStop = Effect.fn("process.pauseForStop")(function* (
    phaseId: string,
    reason: string,
  ) {
    state = pause(state, reason);
    yield* executor.journal({ name: `state/${phaseId}/${attemptNo}/paused`, value: state });
    yield* executor.pause({ runId, phase: phaseId, attempt: attemptNo });
    state = resume(state);
  });

  while (state.status !== "complete") {
    if (state.status === "awaiting-human") {
      const phase = activePhases[state.current];
      const answer = yield* executor.askHuman({
        name: `human/${phase?.id ?? "process"}/${attemptNo}`,
        title: `The process is stuck at ${phase?.id ?? "its last phase"}. What should happen?`,
        detail:
          "retry restarts this phase from the original thread and primary model; stop ends the run.",
        choices: ["retry", "stop"],
      });
      if (answer !== "retry") {
        return yield* stop("The person stopped the process at a human gate.");
      }
      state = answerHuman(state, true);
      fresh = undefined;
      // 不要声称回到主模型却继续在升级线程上跑。
      thread = primaryThread;
      if (phase !== undefined) submissions.delete(phase.id);
      correctionNote = undefined;
      phaseRound += 1;
      yield* executor.journal({
        name: `state/${phase?.id ?? "process"}/${attemptNo}/human`,
        value: state,
      });
      attemptNo += 1;
      continue;
    }

    const phase = activePhases[state.current];
    if (phase === undefined) break;
    const name = `phase/${phase.id}/${phaseRound}`;
    const lastSubmission = submissions.get(phase.id);
    const handoff: HandoffContext = {
      ...(payload.task === undefined ? {} : { task: payload.task }),
      ...(lastSubmission === undefined ? {} : { lastSubmission }),
    };
    const isImplementationPhase =
      implementationPhaseIds.has(phase.id) ||
      (ultracode !== undefined && phase.id === ultracode.implementation);
    if (
      lastSubmission === undefined &&
      fresh === undefined &&
      !builderModelApplied &&
      isImplementationPhase &&
      spec.name !== "process-investigation" &&
      payload.project !== undefined &&
      payload.builderModel !== undefined
    ) {
      builderModelApplied = true;
      fresh = {
        project: payload.project,
        model: modelWithOptions(payload.builderModel),
        ...(payload.runtimeMode === undefined ? {} : { runtimeMode: payload.runtimeMode }),
        ...(payload.workspace === undefined ? {} : { workspace: payload.workspace }),
      };
    }
    const startedFresh = fresh !== undefined;
    const showsPrimaryTask =
      !startedFresh && !taskShown && thread.threadId === primaryThread.threadId;
    const showsTask = startedFresh || showsPrimaryTask;
    // 只在目标线程还没见到用户原话时拼上 User task；fresh 线程由 handoffSummary 自带，避免重复。
    const postedTaskSection =
      !showsPrimaryTask || payload.task === undefined || payload.task.trim() === ""
        ? undefined
        : `User task:\n${payload.task}`;
    const taskSection = [postedTaskSection, taskContext]
      .filter((part): part is string => part !== undefined && part.trim() !== "")
      .join("\n\n");
    const instructionBrief =
      fresh === undefined ? phase.brief : handoffSummary(state, phase.brief, handoff);
    const baseBrief =
      taskSection === "" ? instructionBrief : `${taskSection}\n\n${instructionBrief}`;
    // arena 候选需要用户任务与 design 阶段的产出，而不是只有静态阶段指令。
    const designId = activePhases.find((candidate) => candidate.id === "design")?.id;
    const design = designId === undefined ? undefined : submissions.get(designId);
    const arenaTask = [
      payload.task,
      design === undefined ? undefined : `Design phase result:\n${design.summary}`,
      // 任务已在 arenaTask 首段；用不含任务段的指令，避免重复。
      instructionBrief,
    ]
      .filter((part): part is string => part !== undefined && part.trim() !== "")
      .join("\n\n");
    // 只改名不跑候选就没有多候选严格度；arena 的 invoke 是 step，崩溃重放直接取缓存结果。
    const arenaExecutor = executor.arena;
    const arenaRun =
      payload.ultracode === true &&
      phase.id === "arena" &&
      arenaExecutor !== undefined &&
      payload.project !== undefined &&
      payload.baseRef !== undefined &&
      payload.reviewers !== undefined &&
      payload.reviewers.length > 0
        ? {
            executor: arenaExecutor,
            input: {
              // 每个阶段只跑一次候选：纠正沿用同一份结果，不重付一次全集。
              name: `arena/${phase.id}`,
              task: arenaTask,
              baseRef: payload.baseRef,
              reviewers: reviewersWithOptions(payload.reviewers),
              ...(payload.runtimeMode === undefined ? {} : { runtimeMode: payload.runtimeMode }),
            } satisfies ArenaInput,
          }
        : undefined;
    const arenaAttempted = arenaRun !== undefined;
    const arenaOutcome =
      arenaRun === undefined ? undefined : yield* arenaRun.executor(arenaRun.input);
    if (arenaAttempted) {
      yield* executor.journal({
        name: `arena/${phase.id}/result`,
        value: arenaOutcome ?? null,
      });
    }
    if (payload.ultracode === true && phase.id === "swarm") {
      // 切片尚未被调用方批准；不假装跑过 swarm，把降级写进运行日志。
      yield* executor.journal({
        name: `ultracode/${phase.id}/${attemptNo}/swarm`,
        value: { implementation: "swarm", ran: false, note: "No approved slices; one attempt." },
      });
    }
    // 获胜交接必须带上阶段原指令：实现该阶段的线程自己没看过它。
    const phaseBrief =
      arenaOutcome !== undefined
        ? `${arenaHandoffBrief(arenaOutcome)}\n\n${baseBrief}`
        : arenaAttempted
          ? `${ARENA_NO_WINNER_BRIEF}\n\n${baseBrief}`
          : baseBrief;
    const withCorrection =
      correctionNote === undefined
        ? phaseBrief
        : `${phaseBrief}\n\nPrevious attempt did not pass:\n${correctionNote}`;
    const binding = boundCommandNote(phase, boundCommands);
    const brief = binding === undefined ? withCorrection : `${withCorrection}\n\n${binding}`;
    // 用户 Stop 之后的核查重跑复用同一个阶段提交，不重新派发阶段消息。
    const attempt =
      lastSubmission === undefined
        ? yield* executor.attempt({
            name,
            brief,
            ...(showsTask && originalTask !== undefined ? { originalTask } : {}),
            returns: phase.returns,
            thread,
            fresh,
            delivery: PROCESS_DELIVERY,
          })
        : undefined;
    if (attempt !== undefined) {
      if (showsPrimaryTask && attempt.outcome === "done") taskShown = true;
      if (attempt.thread.threadId !== "") thread = attempt.thread;
      // 换模型只新建一次线程；后续纠正继续这条新线程，而不是每轮再建一条。
      if (startedFresh && attempt.thread.threadId !== "") fresh = undefined;
      if (attempt.outcome === "failed" && isUserStop(attempt.reason)) {
        yield* pauseForStop(phase.id, attempt.reason ?? "The user stopped the process.");
        phaseRound += 1;
        attemptNo += 1;
        continue;
      }
    }

    const submitted =
      lastSubmission ?? (attempt?.outcome === "done" ? readSubmission(attempt.value) : undefined);
    if (submitted !== undefined) submissions.set(phase.id, submitted);
    const sameCommands = sameCommandsOf(phase, boundCommands);
    // 服务端给了评审者与基线就真跑对抗评审；空列表不能起评审（载荷要求至少一席），退回人工裁决。
    const interrogationOutcome =
      submitted !== undefined &&
      payload.reviewers !== undefined &&
      payload.reviewers.length > 0 &&
      payload.baseRef !== undefined &&
      phase.gates.some((gate) => gate.kind === "interrogate")
        ? yield* executor.interrogate({
            name: `interrogate/${phase.id}/${attemptNo}`,
            goal: `${phase.id}: ${submitted.summary}`,
            baseRef: payload.baseRef,
            reviewers: reviewersWithOptions(payload.reviewers),
            ...(payload.runtimeMode === undefined ? {} : { runtimeMode: payload.runtimeMode }),
          })
        : undefined;
    if (isStoppedCheck(interrogationOutcome)) {
      // Stop 不是核查失败：不消耗纠正，暂停后重跑同一轮核查。
      yield* pauseForStop(
        phase.id,
        interrogationOutcome.reason ?? "The user stopped the interrogation.",
      );
      attemptNo += 1;
      continue;
    }
    const interrogation = interrogationOutcome;
    const verificationOutcome =
      submitted !== undefined && needsVerification(phase.gates)
        ? yield* executor.verify({
            name: `verify/${phase.id}/${attemptNo}`,
            thread,
            brief: verificationBrief(phase, submitted, approvedScripts ?? []),
            returns: VerificationReport as unknown as Schema.Codec<VerificationReport, unknown>,
          })
        : undefined;
    if (isStoppedCheck(verificationOutcome)) {
      yield* pauseForStop(phase.id, verificationOutcome.reason ?? "The user stopped verification.");
      attemptNo += 1;
      continue;
    }
    const verification = verificationChecks(verificationOutcome);
    const conclusiveInterrogation = interrogationConclusive(interrogation);
    // 没有提交就没有可确认的东西：只对完整的阶段提交问人。
    let humanApproved = submitted !== undefined;
    const human = humanGates(phase.gates, conclusiveInterrogation);
    // 交给人工的缺口不再作为评审结论参与判定，人工的回答就是这道门禁的裁决。
    const interrogationForGate = conclusiveInterrogation ? interrogation : undefined;
    const checks: GateChecks = {
      ...verification,
      ...(interrogationForGate === undefined ? {} : { interrogation: interrogationForGate }),
      ...(Object.keys(sameCommands).length === 0 ? {} : { sameCommands }),
    };
    const autoApproveHuman = specApproved || payload.runtimeMode === "full-access";
    if (submitted !== undefined) {
      for (const gate of human) {
        if (gate.kind === "human" && autoApproveHuman) continue;
        const answer = yield* executor.decideGate({
          name: `gate/${phase.id}/${attemptNo}/${gate.kind}`,
          title: gateTitle(gate),
          choices: ["approve", "reject"],
          detail: submitted.summary,
        });
        if (answer !== "approve") humanApproved = false;
      }
    }

    const verdicts = evaluateGates(phase.gates, submitted, {
      ...checks,
      schemaValid: submitted !== undefined,
      ...(human.length === 0
        ? {}
        : {
            human: {
              verified: humanApproved,
              detail: humanApproved
                ? interrogation !== undefined &&
                  !conclusiveInterrogation &&
                  interrogation.note !== undefined
                  ? `A person approved this gate despite an inconclusive interrogation: ${interrogation.note}`
                  : "A person approved this gate."
                : "A person rejected this gate.",
            },
          }),
    });
    bindVerifiedCommands(boundCommands, phase, submitted, verdicts);
    yield* executor.journal({ name: `gate/${phase.id}/${attemptNo}`, value: verdicts });
    // 模型自报的结论与引擎的数值裁决都不能单独放行：任一缺口都停到人工。
    const measuredGap =
      submitted === undefined ? undefined : phase.inconclusiveAgainst?.(submissions, submitted);
    if (
      submitted !== undefined &&
      (phase.inconclusiveWhen?.(submitted) === true || measuredGap !== undefined)
    ) {
      state = {
        ...state,
        status: "awaiting-human",
        ...(measuredGap === undefined ? {} : { pauseReason: measuredGap }),
      };
      yield* executor.journal({
        name: `state/${phase.id}/${attemptNo}/inconclusive`,
        value: state,
      });
      attemptNo += 1;
      continue;
    }
    state = recordVerdicts(
      recordEvidence(state, evidenceOf(submitted)),
      verdicts,
      phase.gates.map((gate) => gate.kind),
    );
    const advanced = advance(
      state,
      verdicts.map((verdict) => verdict.verdict),
    );
    state = advanced.state;
    yield* executor.journal({ name: `state/${phase.id}/${attemptNo}`, value: state });

    if (advanced.outcome === "retry" || advanced.outcome === "escalate") {
      // 把上一轮失败点（含存活发现）写进下一次投递，否则纠正只是原样重试。
      const problems = verdicts
        .filter((verdict) => verdict.verdict !== "VERIFIED")
        .map((verdict) => verdict.detail)
        .filter((detail): detail is string => detail !== undefined && detail.trim() !== "");
      const surviving = interrogation?.surviving ?? [];
      correctionNote = [
        ...problems,
        ...(surviving.length === 0
          ? []
          : [`Surviving findings:\n${surviving.map((finding) => `- ${finding}`).join("\n")}`]),
      ].join("\n");
      submissions.delete(phase.id);
      phaseRound += 1;
    } else if (advanced.outcome === "advance" || advanced.outcome === "complete") {
      fresh = undefined;
      correctionNote = undefined;
      phaseRound = 0;
    }

    if (advanced.outcome === "escalate") {
      if (payload.project !== undefined && payload.strongerModel !== undefined) {
        fresh = {
          project: payload.project,
          // 升级线程也继承 Ultracode 开关；角色表里的更强模型与发起模型不同，options 不会自动带上。
          model: modelWithOptions(payload.strongerModel),
          ...(payload.runtimeMode === undefined ? {} : { runtimeMode: payload.runtimeMode }),
          ...(payload.workspace === undefined ? {} : { workspace: payload.workspace }),
        };
      } else {
        state = { ...state, status: "awaiting-human" };
        yield* executor.journal({ name: `state/${phase.id}/${attemptNo}/human`, value: state });
      }
    } else if (advanced.outcome === "advance" || advanced.outcome === "complete") {
      fresh = undefined;
    }
    attemptNo += 1;
  }
  if (
    specApproved &&
    spec.name !== "process-investigation" &&
    payload.runtimeMode !== "full-access"
  ) {
    const answer = yield* executor.decideGate({
      name: "confirm/land",
      title: "All phases verified. Keep and land these changes?",
      choices: ["approve", "reject"],
      detail: `Phases verified: ${state.phaseIds.join(", ")}.`,
    });
    if (answer !== "approve") {
      return yield* stop("The person rejected landing at confirm/land.");
    }
  }
  return reportOf(state, "completed");
});

/** 真实执行者：阶段与核查都走线程的随附 outputSchema 回合，暂停走一次性失败步。 */
const workflowExecutor = (
  payload: ProcessPayload,
  runId: string,
  spec: ProcessPlaybookSpec,
): ProcessExecutor<InRun> => ({
  ...(payload.task === undefined
    ? {}
    : {
        clarify: (task: string) => {
          const setup = clarifySetup(payload, spec);
          return runClarifySpec(
            {
              task,
              ...(setup.workspaceRoot === undefined ? {} : { workspaceRoot: setup.workspaceRoot }),
              writeToDisk: setup.writeToDisk,
              ...(payload.clarifierModel === undefined
                ? {}
                : { clarifierModel: payload.clarifierModel }),
            },
            makeWorkflowClarifyExecutor({
              runId,
              thread: { threadId: payload.thread.threadId },
              taskPosted: payload.taskUnposted !== true,
              ...(payload.project === undefined ? {} : { project: payload.project }),
              ...(setup.workspace === undefined ? {} : { workspace: setup.workspace }),
              ...(payload.clarifierModel === undefined
                ? {}
                : { clarifierModel: payload.clarifierModel }),
            }),
          );
        },
      }),
  attempt: (input) =>
    agent
      .try(input.name, {
        ...(input.fresh === undefined
          ? { thread: input.thread }
          : {
              project: input.fresh.project,
              model: input.fresh.model,
              // 升级线程进入流程线程自己的检出，而不是项目根目录。
              ...(input.fresh.workspace === undefined ? {} : { workspace: input.fresh.workspace }),
              ...(input.fresh.runtimeMode === undefined
                ? {}
                : { runtimeMode: input.fresh.runtimeMode }),
            }),
        brief: input.brief,
        originalTask: input.originalTask,
        returns: input.returns,
      })
      .pipe(
        Effect.map((result) =>
          result.outcome === "done"
            ? {
                outcome: "done" as const,
                value: result.value,
                thread: result.thread,
              }
            : {
                outcome: "failed" as const,
                reason: result.reason,
                // 新线程没建起来时 threadId 为空：调用方保留旧线程并再试一次新线程。
                thread:
                  result.thread ?? (input.fresh === undefined ? input.thread : { threadId: "" }),
              },
        ),
      ),
  verify: (input) => {
    // 核查不能由刚写下阶段产物的同一条线程自证：有项目时新起一条非作者线程。
    const launch = verificationLaunch(payload);
    return agent
      .try(
        input.name,
        launch === undefined
          ? {
              thread: input.thread,
              brief: input.brief,
              returns: input.returns,
            }
          : {
              ...launch,
              brief: input.brief,
              returns: input.returns,
            },
      )
      .pipe(
        Effect.map((result) =>
          result.outcome === "done"
            ? result.value
            : result.outcome === "failed" && isUserStop(result.reason)
              ? { kind: "stopped" as const, reason: result.reason }
              : undefined,
        ),
      );
  },
  arena: (input) => {
    const project = payload.project;
    const judge = input.reviewers[0];
    if (project === undefined || judge === undefined) return Effect.undefined;
    return invoke(input.name, arenaWorkflow, {
      task: input.task,
      rubric: ULTRACODE_RUBRIC,
      project,
      baseRef: input.baseRef,
      // 候选线程绝不比发起方更宽；没有来源时取最保守的模式。
      runtimeMode: input.runtimeMode ?? "approval-required",
      candidates: input.reviewers,
      judge,
    }).pipe(
      Effect.map((result) =>
        result.outcome === "completed"
          ? {
              verdict: result.value.verdict,
              ...(result.value.note === undefined ? {} : { note: result.value.note }),
              ...(result.value.winner === undefined ? {} : { winner: result.value.winner }),
              candidates: result.value.candidates.map((candidate) => ({
                index: candidate.index,
                vendor: candidate.vendor,
                outcome: candidate.outcome,
                ...(candidate.score === undefined ? {} : { score: candidate.score }),
              })),
            }
          : undefined,
      ),
    );
  },
  interrogate: (input) =>
    payload.project === undefined
      ? Effect.undefined
      : invoke(input.name, interrogateWorkflow, {
          goal: input.goal,
          project: payload.project,
          baseRef: input.baseRef,
          reviewers: input.reviewers,
          // 评审线程绝不比发起方更宽；没有来源时取最保守的模式。
          runtimeMode: input.runtimeMode ?? "approval-required",
        }).pipe(
          Effect.map((result) =>
            result.outcome === "completed"
              ? interrogationCheck(result.value)
              : result.outcome === "stopped" || result.outcome === "cancelled"
                ? {
                    kind: "stopped" as const,
                    ...(result.reason === undefined ? {} : { reason: result.reason }),
                  }
                : undefined,
          ),
        ),
  decideGate: (input) =>
    ask(input.name, {
      title: input.title,
      choices: ["approve", "reject"],
      kind: "process",
      ...(input.detail === undefined ? {} : { data: { detail: input.detail } }),
    }).pipe(Effect.map((answer) => (Option.isSome(answer) ? answer.value.choice : undefined))),
  askHuman: (input) =>
    ask(input.name, {
      title: input.title,
      choices: ["retry", "stop"],
      kind: "process",
      ...(input.detail === undefined ? {} : { data: { detail: input.detail } }),
    }).pipe(Effect.map((answer) => (Option.isSome(answer) ? answer.value.choice : undefined))),
  pause: (input) =>
    step(
      `pause/${input.phase}/${input.attempt}`,
      { returns: Schema.Void },
      Effect.gen(function* () {
        const counter = store.entry(
          `process/pause/${runId}/${input.phase}/${input.attempt}`,
          PauseArrival,
        );
        // 首次到达时记下当时的暂停数；只有暂停被记进运行后，重试才算人工恢复。
        const runPauses = yield* (yield* RunState).pauses;
        let pauseAgain = true;
        yield* counter.update((current) => {
          const decision = pauseArrival(Option.getOrUndefined(current), runPauses);
          pauseAgain = decision.pause;
          return decision.entry;
        });
        if (pauseAgain) {
          return yield* new ProcessPaused({
            reason: "The user stopped this process. Resume the run to continue this phase.",
          });
        }
      }),
    ),
  journal: (input) =>
    step(
      `journal/${input.name}`,
      { returns: Schema.Json },
      Effect.succeed(JSON.parse(JSON.stringify(input.value ?? null)) as Schema.Json),
    ),
});

export const defineProcessPlaybook = (spec: ProcessPlaybookSpec) =>
  workflow(
    spec.name,
    {
      version: PROCESS_VERSION,
      payload: ProcessPayloadSchema,
      returns: ProcessReport,
      asks: { process: "Process gate" },
      // A user Stop pauses the process; only a person resumes it, never the clock.
      resumeAfter: [],
    },
    (payload, run) =>
      Effect.gen(function* () {
        // 运行以线程为主题，线程头部据此显示当前流程（见 ProcessIndicator）。
        yield* subject({ threadId: payload.thread.threadId });
        return yield* runProcess(spec, payload, run.id, workflowExecutor(payload, run.id, spec));
      }),
  );
