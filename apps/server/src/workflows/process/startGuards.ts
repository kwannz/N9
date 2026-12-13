// 职责：流程启动的唯一服务端富化/准入管线；WebSocket、MCP 与 CLI 都走这一条路。
// 边界：依赖线程壳、项目壳、实例快照、设置与 conformance 缓存；不执行流程。
// 核心不变量：process-* 读不到线程壳或设置即 fail-closed；客户端字段一律覆盖或删除；
// 发起模型与升级模型都只有通过准入才进入流程。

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
import { dynamicWorkflowModelKey } from "../../mcp/toolkits/dynamicWorkflow/admission.ts";
import { admitProcessModel, type ProcessModeTier } from "./router.ts";
import {
  type ProcessStartInput,
  type ProcessStartModelSelection,
  type ProcessStartProject,
  type ProcessStartShell,
  withProcessStartFields,
  withResolvedStrongerModel,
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

/**
 * 评审席位的厂商按模型端点提供的模型族判定，不看驱动类型（D17）：同一 DeepSeek 端点上的
 * Pi 与 T4 Harness 席位必须是同一个厂商，否则两个驱动名会被当成“跨厂商”而漏掉标注。
 * 认不出的模型回退到驱动名：方向保守，宁可标注缺失多样性，也不虚报多样性。
 */
const VENDOR_BY_MODEL: ReadonlyArray<readonly [RegExp, string]> = [
  [/deepseek/u, "deepseek"],
  [/claude|anthropic/u, "anthropic"],
  [/gpt|openai/u, "openai"],
  [/gemini|antigravity|google/u, "google"],
  [/grok|xai/u, "xai"],
  [/llama|meta/u, "meta"],
  [/mistral|mixtral|devstral/u, "mistral"],
  [/qwen|alibaba/u, "alibaba"],
  [/kimi|moonshot/u, "moonshot"],
  [/glm|zhipu/u, "zhipu"],
];

const reviewerVendor = (driver: string, model: string): string => {
  const normalized = model.toLowerCase();
  return VENDOR_BY_MODEL.find(([pattern]) => pattern.test(normalized))?.[1] ?? driver;
};

const reviewersFor = (
  selection: ProcessStartModelSelection | undefined,
  settings: ProcessStartSettings,
): Array<{ vendor: string; instanceId: string; model: string }> => {
  if (selection === undefined) return [];
  const own = settings.providerInstances[selection.instanceId];
  if (own === undefined) return [];
  return [
    {
      vendor: reviewerVendor(own.driver, selection.model),
      instanceId: selection.instanceId,
      model: selection.model,
    },
  ];
};

/**
 * 一次（实例，模型）的准入档位。缓存以配置里的裸 slug 为键，线程拿的是 provider 可见的
 * `t4-harness/<slug>`，所以这里统一去前缀；协议用解码后的默认值，与探针写入方一致。
 */
const conformanceTierOf = (
  lookup: ProcessStartLookup,
  instanceId: string,
  config: ProcessStartInstance,
  model: string,
): Effect.Effect<ProcessModeTier | undefined> => {
  // Protocol 下拉未持久化时 config 里没有 protocol；读取原始 config 会得到空串而永远不命中。
  const decoded = decodeHarnessSettings(config.config);
  const raw = config.config as
    | { readonly baseUrl?: unknown; readonly protocol?: unknown }
    | undefined;
  const baseUrl = Option.isSome(decoded) ? decoded.value.baseUrl.trim() : readerOf(raw?.baseUrl);
  const protocol = Option.isSome(decoded) ? decoded.value.protocol : readerOf(raw?.protocol);
  return lookup.conformanceTier({
    instanceId,
    model: dynamicWorkflowModelKey(model),
    baseUrl,
    protocol,
  });
};

/** 角色表盖出的升级目标；形状不对就当没有，不能把伪造值送进线程启动。 */
const stampedStrongerModel = (payload: unknown): ProcessStartModelSelection | undefined => {
  const value = (payload as { readonly strongerModel?: unknown } | null)?.strongerModel;
  if (typeof value !== "object" || value === null) return undefined;
  const { instanceId, model } = value as {
    readonly instanceId?: unknown;
    readonly model?: unknown;
  };
  return typeof instanceId === "string" && typeof model === "string"
    ? { instanceId, model }
    : undefined;
};

/**
 * 把升级模型落到真正广告它的启用实例上（自己所在实例优先）。找不到就返回 undefined：
 * 把模型钉在错误的实例上只会白耗纠正次数，转人工更诚实。
 */
const escalationTarget = Effect.fnUntraced(function* (
  model: string,
  ownInstanceId: string,
  ownSnapshot: ProcessStartProvider | null,
  settings: ProcessStartSettings,
  lookup: ProcessStartLookup,
) {
  const wanted = dynamicWorkflowModelKey(model);
  const instances = Object.entries(settings.providerInstances)
    .filter(([, config]) => config.enabled !== false)
    .toSorted(
      ([left], [right]) => Number(right === ownInstanceId) - Number(left === ownInstanceId),
    );
  for (const [instanceId] of instances) {
    const snapshot =
      instanceId === ownInstanceId ? ownSnapshot : yield* lookup.providerSnapshot(instanceId);
    const advertised = snapshot?.models.find(
      (candidate) => candidate.slug === model || dynamicWorkflowModelKey(candidate.slug) === wanted,
    );
    if (advertised !== undefined) return { instanceId, model: advertised.slug };
  }
  return undefined;
});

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
  // 设置读不到时实例、评审者与准入都无从判断，跳过准入就是 fail-open：流程必须不启动。
  if (settings === null) {
    return yield* new ProcessStartRefused({
      reason:
        "The server settings could not be read, so this process cannot be checked and does not start. Try again.",
    });
  }
  const project = yield* lookup.projectShell(shell.projectId);
  const task =
    options?.task === undefined
      ? yield* lookup.latestUserTask(shell.projectId, threadId)
      : options.task;
  let enriched = withProcessStartFields(input, shell, project, {
    ...(task === undefined ? {} : { task }),
    roleModels: settings.roleModels,
  });
  const selection = shell.modelSelection;
  const snapshot =
    selection === undefined ? null : yield* lookup.providerSnapshot(selection.instanceId);
  const model = snapshot?.models.find((candidate) => candidate.slug === selection?.model);
  const profile = ultracodeProfile({
    capabilities: model?.capabilities,
    options: selection?.options as never,
    workflowsEnabled: settings.workflowsEnabled,
  });
  // Workflows off cannot run the profile; the process would be refused anyway, and this reason
  // says why Ultracode degraded instead of dropping the notice and leaving a vanished toggle.
  if (profile.kind === "degraded") {
    return yield* new ProcessStartRefused({ reason: profile.notice });
  }
  enriched = withServerUltracode(enriched, profile.kind === "active");

  // 升级阶梯也只把通过准入的模型送进流程：C 档或不属于任何启用实例的模型不盖章，转人工。
  const stamped = stampedStrongerModel(enriched.payload);
  if (stamped !== undefined) {
    const target = yield* escalationTarget(
      stamped.model,
      selection?.instanceId ?? "",
      snapshot,
      settings,
      lookup,
    );
    const targetConfig =
      target === undefined ? undefined : settings.providerInstances[target.instanceId];
    let admitted: ProcessStartModelSelection | undefined;
    if (target !== undefined && targetConfig !== undefined) {
      if (targetConfig.driver !== T4_HARNESS_DRIVER_KIND) {
        admitted = target;
      } else {
        const tier = yield* conformanceTierOf(
          lookup,
          target.instanceId,
          targetConfig,
          target.model,
        );
        if (admitProcessModel(tier).admitted) admitted = target;
      }
    }
    enriched = withResolvedStrongerModel(enriched, admitted);
  }

  const reviewers = reviewersFor(selection, settings);
  // 8.3 要求每次评审至少两个新起的非作者席位；单驱动部署也要能凑出第二席，
  // 否则 interrogate 永远停在 INCONCLUSIVE。优先跨驱动，其次同驱动的其它实例，
  // 最后退回同一实例的另一个模型（同型号时 D17 会标注未建立跨厂商多样性）。
  if (selection !== undefined) {
    const ownDriver = settings.providerInstances[selection.instanceId]?.driver;
    const others = Object.entries(settings.providerInstances).filter(
      ([instanceId, config]) => instanceId !== selection.instanceId && config.enabled !== false,
    );
    const seats: typeof reviewers = [];
    for (const [instanceId, config] of others) {
      if (config.driver === ownDriver) continue;
      const other = yield* lookup.providerSnapshot(instanceId);
      const candidate = other?.models[0];
      if (candidate === undefined) continue;
      seats.push({
        vendor: reviewerVendor(config.driver, candidate.slug),
        instanceId,
        model: candidate.slug,
      });
      break;
    }
    if (seats.length === 0) {
      for (const [instanceId, config] of others) {
        const other = yield* lookup.providerSnapshot(instanceId);
        const candidate =
          other?.models.find((model) => model.slug !== selection.model) ?? other?.models[0];
        if (candidate === undefined) continue;
        seats.push({
          vendor: reviewerVendor(config.driver, candidate.slug),
          instanceId,
          model: candidate.slug,
        });
        break;
      }
    }
    if (seats.length === 0) {
      const sibling = snapshot?.models.find((model) => model.slug !== selection.model);
      seats.push({
        vendor: reviewerVendor(ownDriver ?? "t4", sibling?.slug ?? selection.model),
        instanceId: selection.instanceId,
        model: sibling?.slug ?? selection.model,
      });
    }
    reviewers.push(...seats);
  }
  enriched = withServerReviewers(enriched, reviewers);

  const own =
    selection === undefined ? undefined : settings.providerInstances[selection.instanceId];
  if (selection !== undefined && own?.driver === T4_HARNESS_DRIVER_KIND) {
    const tier = yield* conformanceTierOf(lookup, selection.instanceId, own, selection.model);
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
