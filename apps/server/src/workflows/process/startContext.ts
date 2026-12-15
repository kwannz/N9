// 职责：把线程与项目里服务端才知道的字段补进流程启动载荷（项目、模式、分支、脚本、任务、更强模型与检出）。
// 边界：纯函数，不查库；调用方负责读出线程壳、项目壳、角色表与最新用户消息。
// 不变量：非 process- 流程原样返回；所有服务端拥有的字段都覆盖或删除客户端值，
// 已批准脚本始终以服务端计算结果替换（空列表也算）；读不到线程壳由调用方 fail-closed。

import { modelIdOf, parseRoleModels, strongerModelFor } from "./escalation.ts";

export interface ProcessStartModelSelection {
  readonly instanceId: string;
  readonly model: string;
  /** 模型自身的选项（如 reasoning effort）；Ultracode 画像据此判断。 */
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
  readonly supportsPlanMode?: boolean;
}

const NO_DEDICATED_PLAN_MODE_DRIVERS: ReadonlySet<string> = new Set([
  "pi",
  "t4",
  "muse",
  "kiro",
  "fx",
]);

export const supportsDedicatedPlanMode = (
  driver: string | undefined,
  showInteractionModeToggle?: boolean,
): boolean => {
  if (showInteractionModeToggle === false) return false;
  return driver === undefined || !NO_DEDICATED_PLAN_MODE_DRIVERS.has(driver);
};

export interface ProcessStartShell {
  readonly projectId: string;
  readonly runtimeMode: string;
  readonly branch: string | null;
  readonly worktreePath?: string | null;
  readonly modelSelection?: ProcessStartModelSelection;
}

export interface ProcessStartProject {
  readonly scripts: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly icon: string;
  }>;
  readonly workspaceRoot?: string;
}

export interface ProcessStartInput {
  readonly workflow: string;
  readonly payload: unknown;
  readonly idempotencyKey: string;
}

/** 阶段任务对应的角色表键；feature/refactoring 共用 pstack 的角色行。 */
const processRoleFor = (workflow: string): string => {
  const route = workflow.startsWith("process-") ? workflow.slice("process-".length) : workflow;
  return route === "feature" || route === "refactoring" ? "feature, refactoring" : route;
};

/**
 * 角色表里下一个更强的模型。返回 payload 需要的形状；只有确实不同才盖章，
 * 找不到（或当前已是最后一个）时返回 undefined，让升级阶梯安全地落到人工。
 */
const strongerModelStamp = (
  roleModels: string | undefined,
  role: string,
  currentModel: string | undefined,
  instanceId: string,
): ProcessStartModelSelection | undefined => {
  if (roleModels === undefined || roleModels.trim() === "") return undefined;
  const value = strongerModelFor(parseRoleModels(roleModels), role, currentModel);
  const model = value === undefined ? undefined : modelIdOf(value);
  // 角色表里的 inherit-parent/auto 不是模型 id，不能盖进 payload。
  if (model === undefined || model === "" || model === "inherit-parent" || model === "auto") {
    return undefined;
  }
  return model === currentModel ? undefined : { instanceId, model };
};

export const strongerModelFromRoleModels = (
  workflow: string,
  selection: ProcessStartModelSelection | undefined,
  roleModels: string | undefined,
): ProcessStartModelSelection | undefined => {
  if (selection === undefined) return undefined;
  return strongerModelStamp(
    roleModels,
    processRoleFor(workflow),
    selection.model,
    selection.instanceId,
  );
};

/** 角色表未给出更强模型时按 builder、clarifier 找与发起模型不同的已准入兜底。 */
export const fallbackStrongerModel = (
  selection: ProcessStartModelSelection | undefined,
  builderModel: ProcessStartModelSelection | undefined,
  clarifierModel: ProcessStartModelSelection | undefined,
): ProcessStartModelSelection | undefined => {
  if (selection === undefined) return undefined;
  for (const candidate of [builderModel, clarifierModel]) {
    if (candidate === undefined) continue;
    if (candidate.instanceId === selection.instanceId && candidate.model === selection.model) {
      continue;
    }
    return {
      instanceId: candidate.instanceId,
      model: candidate.model,
      ...(candidate.options === undefined ? {} : { options: candidate.options }),
    };
  }
  return undefined;
};

export interface ProcessStartContext {
  /** 发起流程的用户任务；服务端从线程最新用户消息读出。 */
  readonly task?: string;
  /** 设置里的 pstack 角色表文本。 */
  readonly roleModels?: string;
  /** 服务端解析并准入后的需求理解/澄清模型。 */
  readonly clarifierModel?: ProcessStartModelSelection;
  /** 服务端解析并准入后的 0->1 构建模型。 */
  readonly builderModel?: ProcessStartModelSelection;
}

/**
 * 客户端只带 `thread.threadId`；其余字段从这里补齐，避免每个宿主重复拼装。
 * 客户端给的 project/runtimeMode/scripts 等一律覆盖，不能借 payload 伪造权限或脚本。
 */
export const withProcessStartFields = <I extends ProcessStartInput>(
  input: I,
  shell: ProcessStartShell | null,
  project: ProcessStartProject | null,
  context: ProcessStartContext = {},
): I => {
  if (!input.workflow.startsWith("process-") || shell === null) return input;
  const payload = input.payload as Record<string, unknown> | null;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return input;
  if (typeof (payload.thread as { threadId?: unknown } | undefined)?.threadId !== "string") {
    return input;
  }
  const approvedScripts = (project?.scripts ?? []).map((script) => ({
    id: script.id,
    command: script.command,
  }));
  if (!approvedScripts.some((script) => script.id === "test")) {
    const testScript = project?.scripts.find((script) => script.icon === "test");
    if (testScript !== undefined) {
      approvedScripts.push({ id: "test", command: testScript.command });
    }
  }
  const selection = shell.modelSelection;
  const strongerModel =
    selection === undefined
      ? undefined
      : (strongerModelFromRoleModels(input.workflow, selection, context.roleModels) ??
        fallbackStrongerModel(selection, context.builderModel, context.clarifierModel));
  // 升级线程进入流程线程自己的检出；没有 worktree 时用它的分支。
  const workspace =
    shell.worktreePath !== null && shell.worktreePath !== undefined
      ? {
          type: "existing_worktree" as const,
          worktreePath: shell.worktreePath,
          ...(shell.branch === null ? {} : { branch: shell.branch }),
        }
      : shell.branch === null
        ? undefined
        : { type: "root" as const, branch: shell.branch };
  const workspaceRoot =
    typeof project?.workspaceRoot === "string" && project.workspaceRoot.trim() !== ""
      ? project.workspaceRoot
      : undefined;
  const {
    project: _clientProject,
    runtimeMode: _clientRuntimeMode,
    baseRef: _clientBaseRef,
    approvedScripts: _clientScripts,
    task: _clientTask,
    strongerModel: _clientStrongerModel,
    workspace: _clientWorkspace,
    ultracode: _clientUltracode,
    reviewers: _clientReviewers,
    clarifierModel: _clientClarifierModel,
    builderModel: _clientBuilderModel,
    workspaceRoot: _clientWorkspaceRoot,
    ...rest
  } = payload;
  return {
    ...input,
    payload: {
      ...rest,
      project: shell.projectId,
      runtimeMode: shell.runtimeMode,
      baseRef: shell.branch ?? "HEAD",
      // 客户端说批过什么脚本都不算；服务端算出的列表（含空列表）总是覆盖。
      approvedScripts,
      ...(context.task === undefined ? {} : { task: context.task }),
      ...(strongerModel === undefined ? {} : { strongerModel }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(context.clarifierModel === undefined ? {} : { clarifierModel: context.clarifierModel }),
      ...(context.builderModel === undefined ? {} : { builderModel: context.builderModel }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    },
  } as I;
};

/**
 * Ultracode 是服务端根据模型画像与线程选择盖的章。客户端直接写 true 不算：
 * 画像不活跃时字段被删除，活跃时才写入 true。
 */
export const withServerUltracode = <I extends ProcessStartInput>(input: I, active: boolean): I => {
  if (!input.workflow.startsWith("process-")) return input;
  const payload = input.payload as Record<string, unknown> | null;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return input;
  const { ultracode: _clientUltracode, ...rest } = payload;
  return { ...input, payload: active ? { ...rest, ultracode: true } : rest } as I;
};

/**
 * 评审者席位由服务端挑选；客户端给的列表一律覆盖。没有席位时不写字段：runner 把
 * `reviewers` 缺席当作“没有评审、该门禁落到人工”，空数组却会以非法载荷启动 interrogate。
 */
export const withServerReviewers = <I extends ProcessStartInput>(
  input: I,
  reviewers: ReadonlyArray<ProcessStartModelSelection & { readonly vendor: string }>,
): I => {
  if (!input.workflow.startsWith("process-")) return input;
  const payload = input.payload as Record<string, unknown> | null;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return input;
  const { reviewers: _clientReviewers, ...rest } = payload;
  return {
    ...input,
    payload: reviewers.length === 0 ? rest : { ...rest, reviewers },
  } as I;
};

/**
 * 用服务端解析并准入后的升级目标改写载荷。`undefined` 表示角色表里的下一条不能进入
 * 流程（找不到它所在的实例，或该实例的准入结论是 C 档），必须删掉角色表推出的章，
 * 让纠正用尽后落到人工，而不是把 C 档模型送进流程。
 */
export const withResolvedStrongerModel = <I extends ProcessStartInput>(
  input: I,
  strongerModel: ProcessStartModelSelection | undefined,
): I => {
  if (!input.workflow.startsWith("process-")) return input;
  const payload = input.payload as Record<string, unknown> | null;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return input;
  const { strongerModel: _stamped, ...rest } = payload;
  return {
    ...input,
    payload: strongerModel === undefined ? rest : { ...rest, strongerModel },
  } as I;
};
