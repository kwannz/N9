// 职责：流程启动的唯一服务端富化/准入管线；WebSocket、MCP 与 CLI 都走这一条路。
// 边界：依赖线程壳、项目壳、实例快照、设置与 conformance 缓存；不执行流程。
// 核心不变量：process-* 读不到线程壳即 fail-closed；客户端字段一律覆盖或删除；
// 准入为 C 档时拒绝启动。

import { type ModelCapabilities, ProjectId, ThreadId } from "@t4tools/contracts";
import {
  readT4HarnessConformanceReport,
  t4HarnessConformanceCachePath,
  t4HarnessEndpointIdentity,
} from "@t4tools/provider-t4/server";
import { T4_HARNESS_DRIVER_KIND, T4HarnessSettings } from "@t4tools/provider-t4/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { admitProcessModel, type ProcessModeTier } from "./router.ts";
import {
  type ProcessStartInput,
  type ProcessStartModelSelection,
  type ProcessStartProject,
  type ProcessStartShell,
  withProcessStartFields,
  withServerReviewers,
  withServerUltracode,
} from "./startContext.ts";
import { ultracodeProfile } from "./ultracode.ts";

const decodeHarnessSettings = Schema.decodeUnknownOption(T4HarnessSettings);

/** 流程启动被服务端拒绝；消息可直接展示给调用方。 */
export class ProcessStartRefused extends Schema.TaggedError<ProcessStartRefused>()(
  "ProcessStartRefused",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

interface ProcessStartInstance {
  readonly driver: string;
  readonly enabled?: boolean;
  readonly config?: unknown;
}

export interface ProcessStartSettings {
  readonly roleModels: string;
  readonly workflowsEnabled: boolean;
  readonly providerInstances: Readonly<Record<string, ProcessStartInstance>>;
}

export interface ProcessStartProvider {
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly capabilities?: ModelCapabilities | null;
  }>;
}

/** 富化需要的全部外部事实；真实层从服务读取，测试注入假实现。 */
export interface ProcessStartLookup {
  readonly threadShell: (threadId: string) => Effect.Effect<ProcessStartShell | null>;
  readonly projectShell: (projectId: string) => Effect.Effect<ProcessStartProject | null>;
  readonly settings: Effect.Effect<ProcessStartSettings | null>;
  readonly latestUserTask: (
    projectId: string,
    threadId: string,
  ) => Effect.Effect<string | undefined>;
  readonly providerSnapshot: (instanceId: string) => Effect.Effect<ProcessStartProvider | null>;
  readonly conformanceTier: (input: {
    readonly instanceId: string;
    readonly model: string;
    readonly baseUrl: string;
    readonly protocol: string;
  }) => Effect.Effect<ProcessModeTier | undefined>;
}

const readerOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** 读不到（错误或服务缺陷）都按缺口处理；中断不是缺陷，仍然传播。 */
const quietly = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fallback: A,
): Effect.Effect<A, never, R> =>
  Effect.orElseSucceed(effect, () => fallback).pipe(
    Effect.catchDefect(() => Effect.succeed(fallback)),
  );

const reviewersFor = (
  selection: ProcessStartModelSelection | undefined,
  settings: ProcessStartSettings | null,
): Array<{ vendor: string; instanceId: string; model: string }> => {
  if (selection === undefined || settings === null) return [];
  const own = settings.providerInstances[selection.instanceId];
  if (own === undefined) return [];
  const reviewers: Array<{ vendor: string; instanceId: string; model: string }> = [
    { vendor: own.driver, instanceId: selection.instanceId, model: selection.model },
  ];
  return reviewers;
};

/** Ultracode 画像是否活跃；路由的 avoidDirect 与启动载荷的 ultracode 必须用同一判定。 */
export const ultracodeActive = (input: {
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly options: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined;
  readonly workflowsEnabled: boolean;
}): boolean =>
  ultracodeProfile({
    capabilities: input.capabilities,
    options: input.options as never,
    workflowsEnabled: input.workflowsEnabled,
  }).kind === "active";

/**
 * 富化一次流程启动。非 process-* 原样返回；process-* 必须能读到线程壳，否则拒绝。
 * 顺序固定：先补齐/覆盖服务端字段，再按画像写 ultracode，最后按驱动挑评审者并做准入。
 */
export const enrichProcessStart = Effect.fn("process.enrichStart")(function* <
  I extends ProcessStartInput,
>(
  input: I,
  lookup: ProcessStartLookup,
  /** 服务端自己发起流程时消息尚未入线程：用它替代最新的用户消息作为任务。 */
  options?: { readonly task?: string },
): Effect.fn.Return<I, ProcessStartRefused> {
  if (!input.workflow.startsWith("process-")) return input;
  const payload = input.payload as Record<string, unknown> | null;
  const thread = payload?.thread as { readonly threadId?: unknown } | undefined;
  const threadId = typeof thread?.threadId === "string" ? thread.threadId : undefined;
  if (threadId === undefined) {
    return yield* new ProcessStartRefused({
      reason: "A process workflow must start from an existing thread; the payload names none.",
    });
  }
  const shell = yield* lookup.threadShell(threadId);
  if (shell === null) {
    return yield* new ProcessStartRefused({
      reason: `A process workflow must start from an existing thread; thread ${threadId} was not found or could not be read.`,
    });
  }
  const settings = yield* lookup.settings;
  const project = yield* lookup.projectShell(shell.projectId);
  const task =
    options?.task === undefined
      ? yield* lookup.latestUserTask(shell.projectId, threadId)
      : options.task;
  let enriched = withProcessStartFields(input, shell, project, {
    ...(task === undefined ? {} : { task }),
    ...(settings === null ? {} : { roleModels: settings.roleModels }),
  });
  const selection = shell.modelSelection;
  const snapshot =
    selection === undefined ? null : yield* lookup.providerSnapshot(selection.instanceId);
  const model = snapshot?.models.find((candidate) => candidate.slug === selection?.model);
  enriched = withServerUltracode(
    enriched,
    ultracodeActive({
      capabilities: model?.capabilities,
      options: selection?.options,
      workflowsEnabled: settings?.workflowsEnabled ?? false,
    }),
  );

  const reviewers = reviewersFor(selection, settings);
  // 8.3 要求每次评审至少两个新起的非作者席位；单驱动部署也要能凑出第二席，
  // 否则 interrogate 永远停在 INCONCLUSIVE。优先跨驱动，其次同驱动的其它实例，
  // 最后退回同一实例的另一个模型（同型号时 D17 会标注未建立跨厂商多样性）。
  if (selection !== undefined) {
    const ownDriver = settings?.providerInstances[selection.instanceId]?.driver;
    const others = Object.entries(settings?.providerInstances ?? {}).filter(
      ([instanceId, config]) => instanceId !== selection.instanceId && config.enabled !== false,
    );
    const seats: typeof reviewers = [];
    for (const [instanceId, config] of others) {
      if (config.driver === ownDriver) continue;
      const other = yield* lookup.providerSnapshot(instanceId);
      const candidate = other?.models[0];
      if (candidate === undefined) continue;
      seats.push({ vendor: config.driver, instanceId, model: candidate.slug });
      break;
    }
    if (seats.length === 0) {
      for (const [instanceId, config] of others) {
        const other = yield* lookup.providerSnapshot(instanceId);
        const candidate =
          other?.models.find((model) => model.slug !== selection.model) ?? other?.models[0];
        if (candidate === undefined) continue;
        seats.push({ vendor: config.driver, instanceId, model: candidate.slug });
        break;
      }
    }
    if (seats.length === 0) {
      const sibling = snapshot?.models.find((model) => model.slug !== selection.model);
      seats.push({
        vendor: ownDriver ?? "t4",
        instanceId: selection.instanceId,
        model: sibling?.slug ?? selection.model,
      });
    }
    reviewers.push(...seats);
  }
  enriched = withServerReviewers(enriched, reviewers);

  const own =
    selection === undefined ? undefined : settings?.providerInstances[selection.instanceId];
  if (selection !== undefined && own?.driver === T4_HARNESS_DRIVER_KIND) {
    // 与探针写入方共用解码后的默认值：Protocol 下拉未持久化时 config 里没有 protocol，
    // 读取原始 config 会得到空串，身份与缓存永不匹配而 fail-open。
    const decoded = decodeHarnessSettings(own.config);
    const raw = own.config as
      | { readonly baseUrl?: unknown; readonly protocol?: unknown }
      | undefined;
    const baseUrl = Option.isSome(decoded) ? decoded.value.baseUrl.trim() : readerOf(raw?.baseUrl);
    const protocol = Option.isSome(decoded) ? decoded.value.protocol : readerOf(raw?.protocol);
    const tier = yield* lookup.conformanceTier({
      instanceId: selection.instanceId,
      model: selection.model,
      baseUrl,
      protocol,
    });
    const admission = admitProcessModel(tier);
    if (!admission.admitted) {
      return yield* new ProcessStartRefused({ reason: admission.reason });
    }
  }
  return enriched;
});

export class ProcessStartGuards extends Context.Service<
  ProcessStartGuards,
  {
    readonly enrich: <I extends ProcessStartInput>(
      input: I,
      options?: { readonly task?: string },
    ) => Effect.Effect<I, ProcessStartRefused>;
  }
>()("t4/workflows/process/startGuards/ProcessStartGuards") {}

/** 真实查找：线程/项目/设置/实例快照来自服务，conformance 缓存从配置目录读。 */
export const lookupFromServices = Effect.fnUntraced(function* () {
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const lookup: ProcessStartLookup = {
    threadShell: (threadId) =>
      quietly(
        threadManagement.getThreadShell(ThreadId.make(threadId)).pipe(
          Effect.map((shell): ProcessStartShell | null =>
            shell === null
              ? null
              : {
                  projectId: shell.projectId,
                  runtimeMode: shell.runtimeMode,
                  branch: shell.branch,
                  worktreePath: shell.worktreePath,
                  modelSelection: {
                    instanceId: shell.modelSelection.instanceId,
                    model: shell.modelSelection.model,
                    ...(shell.modelSelection.options === undefined
                      ? {}
                      : { options: shell.modelSelection.options }),
                  },
                },
          ),
        ),
        null,
      ),
    projectShell: (projectId) =>
      quietly(
        projectService
          .getShell(ProjectId.make(projectId) as never)
          .pipe(Effect.map((project) => (Option.isSome(project) ? project.value : null))),
        null,
      ),
    settings: quietly(
      serverSettings.getSettings.pipe(
        Effect.map((settings) => ({
          roleModels: settings.roleModels,
          workflowsEnabled: settings.workflowsEnabled,
          providerInstances: settings.providerInstances as Readonly<
            Record<string, ProcessStartInstance>
          >,
        })),
      ),
      null,
    ),
    latestUserTask: (projectId, threadId) =>
      quietly(
        threadManagement
          .getProjectThreadRecords(
            { projectId: ProjectId.make(projectId) as never, threadId: ThreadId.make(threadId) },
            ["messages"],
            { messageRoles: ["user"], recentMessageLimit: 1 },
          )
          .pipe(
            Effect.map((records) => {
              const text = records.messages.at(-1)?.text.trim();
              return text === undefined || text === "" ? undefined : text;
            }),
          ),
        undefined,
      ),
    providerSnapshot: (instanceId) =>
      quietly(
        providerInstances
          .getInstance(instanceId as never)
          .pipe(
            Effect.flatMap((instance) =>
              instance === undefined
                ? Effect.succeed(null)
                : instance.snapshot.getSnapshot.pipe(
                    Effect.map((snapshot) => ({ models: snapshot.models })),
                  ),
            ),
          ),
        null,
      ),
    conformanceTier: ({ instanceId, model, baseUrl, protocol }) =>
      quietly(
        Effect.gen(function* () {
          const filePath = yield* t4HarnessConformanceCachePath({
            providerStatusCacheDir: config.providerStatusCacheDir,
            instanceId,
          });
          const report = yield* readT4HarnessConformanceReport({
            filePath,
            instanceId,
            endpoint: t4HarnessEndpointIdentity({ baseUrl, protocol, model }),
            model,
          });
          return report?.tier;
        }).pipe(Effect.provide(NodeServices.layer)),
        undefined,
      ),
  };
  return lookup;
});

/** 用给定查找构造服务；WS 直接用它，不必再声明一层 Layer 依赖。 */
export const makeProcessStartGuards = (lookup: ProcessStartLookup): ProcessStartGuards["Service"] =>
  ProcessStartGuards.of({
    enrich: Effect.fn("ProcessStartGuards.enrich")(function* <I extends ProcessStartInput>(
      input: I,
      options?: { readonly task?: string },
    ) {
      return yield* enrichProcessStart(input, lookup, options);
    }),
  });

export const layer = Layer.effect(
  ProcessStartGuards,
  Effect.gen(function* () {
    return makeProcessStartGuards(yield* lookupFromServices());
  }),
);
