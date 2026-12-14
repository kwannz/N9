// 职责：t4_dynamic_workflow 的准入：Labs 开关、驱动类型与 C11 结论，以及 C11 结论的实例级缓存。
// 边界：只读 provider 状态缓存目录；非 T4 Harness 驱动的线程不查探针，所有驱动共用同一条准入。
// 不变量：T4 Harness 模型只有显式通过 C11 才准入；缓存只在实例、端点与模型都匹配时复用。

import {
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerSettings,
  type ThreadId,
} from "@t4tools/contracts";
import {
  admitDynamicWorkflow,
  type DynamicWorkflowProbeVerdict,
} from "@t4tools/harness-core/conformance/dynamicWorkflow";
import { writeFileStringAtomically } from "@t4tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  normalizeT4HarnessBaseUrl,
  T4_HARNESS_DRIVER_KIND,
  T4_HARNESS_PI_PROVIDER_ID,
  T4HarnessSettings,
} from "@t4tools/provider-t4/settings";
import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";

/** 状态缓存目录下的子目录；与 P12 的准入缓存并列，互不覆盖。 */
const ADMISSION_CACHE_DIRECTORY = "t4-harness-conformance";

const ADMISSION_ENTRY_SCHEMA = Schema.Struct({
  endpoint: Schema.String,
  verdict: Schema.Literals(["pass", "fail"]),
  reason: Schema.String,
  checkedAt: Schema.String,
});

const ADMISSION_CACHE_SCHEMA = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: Schema.String,
  models: Schema.Record(Schema.String, ADMISSION_ENTRY_SCHEMA),
});

const decodeCache = Schema.decodeUnknownEffect(Schema.fromJsonString(ADMISSION_CACHE_SCHEMA));
const encodeCache = Schema.encodeEffect(Schema.fromJsonString(ADMISSION_CACHE_SCHEMA));

export interface DynamicWorkflowAdmissionEntry {
  readonly endpoint: string;
  readonly verdict: DynamicWorkflowProbeVerdict;
  readonly reason: string;
  readonly checkedAt: string;
}

export interface DynamicWorkflowAdmissionCache {
  readonly version: 1;
  readonly instanceId: string;
  readonly models: Readonly<Record<string, DynamicWorkflowAdmissionEntry>>;
}

/**
 * 端点身份用于让换端点后的 C11 结论失效。与 P12 的缓存身份同义：先按协议归一化地址
 * （Anthropic 去掉尾部 `/v1`，否则同一端点会算出两个键），再去凭据、保留路径与查询串
 * （网关常用查询串区分路由），把疑似密钥的查询值抹掉，再带上协议与模型。
 */
export function dynamicWorkflowEndpointIdentity(input: {
  readonly baseUrl: string;
  readonly protocol: string;
  readonly model: string;
}): string {
  const trimmed = normalizeT4HarnessBaseUrl(input.baseUrl, input.protocol);
  let address = trimmed;
  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    url.hash = "";
    for (const key of url.searchParams.keys()) {
      if (/key|token|secret|auth|password/iu.test(key)) url.searchParams.set(key, "redacted");
    }
    address = url.toString();
  } catch {
    address = trimmed.replace(/\/\/[^/@\s]*@/u, "//");
  }
  return `${input.protocol.trim()} ${address} ${input.model.trim()}`;
}

const decodeHarnessSettings = Schema.decodeUnknownOption(T4HarnessSettings);

/**
 * The admission cache key and endpoint identity both use the configured model slug. A thread
 * selects the provider-visible `t4-harness/<slug>`, so the gate strips that prefix; the writer
 * already stores the bare slug.
 */
export function dynamicWorkflowModelKey(model: string): string {
  const prefix = `${T4_HARNESS_PI_PROVIDER_ID}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}

/**
 * Endpoint identity built from an instance's raw config with the same decoded defaults the
 * probe writer uses. Reading raw `protocol` would miss the schema default (`openai-chat`) and
 * never match the report a default-configured instance wrote.
 */
export function dynamicWorkflowEndpointIdentityFromConfig(input: {
  readonly config: unknown;
  readonly model: string;
}): string | undefined {
  const settings = decodeHarnessSettings(input.config);
  if (Option.isNone(settings)) return undefined;
  const baseUrl = settings.value.baseUrl.trim();
  if (baseUrl.length === 0) return undefined;
  return dynamicWorkflowEndpointIdentity({
    baseUrl,
    protocol: settings.value.protocol,
    model: input.model,
  });
}

/** 一个实例一份文件；文件名只由实例 id 决定。 */
export const dynamicWorkflowAdmissionCachePath = Effect.fn("dynamicWorkflowAdmissionCachePath")(
  function* (input: {
    readonly providerStatusCacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(
      input.providerStatusCacheDir,
      ADMISSION_CACHE_DIRECTORY,
      `dynamic-workflow-${input.instanceId}.json`,
    );
  },
);

const readAdmissionCache = Effect.fn("readDynamicWorkflowAdmissionCache")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return undefined;
  const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  if (raw.trim().length === 0) return undefined;
  return yield* decodeCache(raw).pipe(Effect.orElseSucceed(() => undefined));
});

/** 读取一个（实例，模型）的 C11 结论；实例、端点或模型不匹配都视为没有记录。 */
export const readDynamicWorkflowAdmission = Effect.fn("readDynamicWorkflowAdmission")(
  function* (input: {
    readonly filePath: string;
    readonly instanceId: ProviderInstanceId;
    readonly endpoint: string;
    readonly model: string;
  }) {
    const cache = yield* readAdmissionCache(input.filePath);
    if (cache === undefined || cache.instanceId !== input.instanceId) return undefined;
    const entry = cache.models[input.model];
    if (entry === undefined || entry.endpoint !== input.endpoint) return undefined;
    return entry;
  },
);

/** 合并写入一份结论；同一实例的其它模型记录保留。写失败不阻断准入测试本身。 */
export const writeDynamicWorkflowAdmission = Effect.fn("writeDynamicWorkflowAdmission")(
  function* (input: {
    readonly filePath: string;
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly entry: DynamicWorkflowAdmissionEntry;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const existing = yield* readAdmissionCache(input.filePath);
    const source =
      existing !== undefined && existing.instanceId === input.instanceId ? existing.models : {};
    const cache: DynamicWorkflowAdmissionCache = {
      version: 1,
      instanceId: input.instanceId,
      models: { ...source, [input.model]: input.entry },
    };
    const contents = yield* encodeCache(cache);
    yield* fs
      .makeDirectory(path.dirname(input.filePath), { recursive: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    yield* writeFileStringAtomically({ filePath: input.filePath, contents }).pipe(
      Effect.catch((error) => Effect.logWarning("failed to write C11 admission cache", error)),
    );
  },
);

export interface DynamicWorkflowGateInput {
  /** Settings → Labs → Workflows。 */
  readonly workflowsEnabled: boolean;
  /** 线程 provider 实例的驱动；未知时按拒绝处理。 */
  readonly driver: ProviderDriverKind | undefined;
  /** T4 Harness 模型的 C11 结论；非 T4 Harness 驱动忽略。 */
  readonly verdict: DynamicWorkflowProbeVerdict | undefined;
}

export interface DynamicWorkflowGate {
  readonly admitted: boolean;
  /** 拒绝时给模型与界面的一句话；准入时为空串。 */
  readonly reason: string;
}

/**
 * 准入规则：Labs 关闭拒绝；未知驱动拒绝；非 T4 Harness 的 CLI 驱动没有探针，直接准入；
 * T4 Harness 驱动只认显式 C11 pass。所有驱动（含 Claude）走同一条规则（D14 覆写）。
 */
export function dynamicWorkflowGate(input: DynamicWorkflowGateInput): DynamicWorkflowGate {
  if (!input.workflowsEnabled) {
    return {
      admitted: false,
      reason:
        "Dynamic workflows are off on this server. Turn on Settings → Labs → Workflows to use them.",
    };
  }
  if (input.driver === undefined) {
    return { admitted: false, reason: "The calling thread's provider is unknown." };
  }
  if (input.driver !== T4_HARNESS_DRIVER_KIND) return { admitted: true, reason: "" };
  const admission = admitDynamicWorkflow(input.verdict);
  return { admitted: admission.admitted, reason: admission.reason };
}

/**
 * 实例配置的稳定摘要：对象键排序后再序列化，任一字段变化都换缓存键（P76）。
 * 只用于缓存键，不需要抗碰撞。
 */
export function dynamicWorkflowInstanceConfigDigest(config: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  };
  return JSON.stringify(canonical(config)) ?? "";
}

/**
 * 线程 provider 实例的解析后配置。内置默认实例（Claude、Codex、Pi…）通常不写进
 * `settings.providerInstances`，必须按默认实例规则补出来；未知实例仍返回 undefined，
 * 没有默认实例的驱动（`t4`、`acpRegistry`）也不会被凭空造出来。
 */
export const dynamicWorkflowInstanceConfig = (
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | undefined => deriveProviderInstanceConfigMap(settings)[instanceId];

/** 一个线程的准入输入：/mcp 的可见性与每轮的许可提醒都从同一份事实出发。 */
export interface DynamicWorkflowThreadFacts {
  readonly workflowsEnabled: boolean;
  readonly driver: ProviderDriverKind | undefined;
  readonly config: unknown;
  /** 线程当前选择的模型（可以是 `t4-harness/<slug>`）。 */
  readonly model: string;
  readonly instanceId: ProviderInstanceId;
  /** provider 状态缓存目录；缺失时 T4 Harness 拿不到探针结论。 */
  readonly providerStatusCacheDir: string | undefined;
}

/**
 * 线程准入的唯一定论：读一次 C11 缓存再走 `dynamicWorkflowGate`。读失败按没有结论处理，
 * 因此 /mcp 的可见性与 appContext 里那条许可提醒不会各判各的（P77）。
 */
export const dynamicWorkflowThreadAdmission = Effect.fn("dynamicWorkflowThreadAdmission")(
  function* (
    input: DynamicWorkflowThreadFacts,
  ): Effect.fn.Return<DynamicWorkflowGate, never, FileSystem.FileSystem | Path.Path> {
    if (!input.workflowsEnabled || input.driver === undefined) {
      return dynamicWorkflowGate({
        workflowsEnabled: input.workflowsEnabled,
        driver: input.driver,
        verdict: undefined,
      });
    }
    const cacheDirectory = input.providerStatusCacheDir;
    let verdict: DynamicWorkflowProbeVerdict | undefined;
    if (input.driver === T4_HARNESS_DRIVER_KIND && cacheDirectory !== undefined) {
      // The cache stores the configured model slug; the thread carries `t4-harness/<slug>`.
      const model = dynamicWorkflowModelKey(input.model);
      const endpoint = dynamicWorkflowEndpointIdentityFromConfig({
        config: input.config,
        model,
      });
      if (endpoint !== undefined) {
        verdict = yield* Effect.gen(function* () {
          const filePath = yield* dynamicWorkflowAdmissionCachePath({
            providerStatusCacheDir: cacheDirectory,
            instanceId: input.instanceId,
          });
          const entry = yield* readDynamicWorkflowAdmission({
            filePath,
            instanceId: input.instanceId,
            endpoint,
            model,
          });
          return entry?.verdict;
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    return dynamicWorkflowGate({
      workflowsEnabled: input.workflowsEnabled,
      driver: input.driver,
      verdict,
    });
  },
);

/** 供界面与日志用的线程标识；与 `McpInvocationScope.thread` 同形。 */
export interface DynamicWorkflowThreadRef {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
}

/**
 * 准入结论的版本号。MCP 中间件按线程缓存工具可见性一分钟；写完成 C11 结论后 bump 一次，
 * 缓存键随之变化，下一次 /mcp 请求立刻读到新结论，不需要重启服务。
 */
export class DynamicWorkflowAdmissionRevision extends Context.Service<
  DynamicWorkflowAdmissionRevision,
  {
    readonly current: Effect.Effect<number>;
    readonly bump: Effect.Effect<void>;
  }
>()("t4/mcp/toolkits/dynamicWorkflow/admission/DynamicWorkflowAdmissionRevision") {}

export const layerDynamicWorkflowAdmissionRevision = Layer.effect(
  DynamicWorkflowAdmissionRevision,
  Effect.gen(function* () {
    const revision = yield* Ref.make(0);
    return {
      current: Ref.get(revision),
      bump: Ref.update(revision, (value) => value + 1),
    };
  }),
);
