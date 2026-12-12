// 职责：T4 Harness 对外声明的运行模式与审批能力，并逐项列出声明值供测试核对。
// 边界：纯数据与读取函数；不启动 Pi、不读设置；驱动构造 Pi 适配器时注入这份覆盖。
// 不变量：运行模式不含 auto；声明的审批能力必须与权限扩展的实际行为一致。

import type { OrchestrationV2ProviderCapabilities, RuntimeMode } from "@t4tools/contracts";

/** T4 Harness 只覆盖这两节；与 Pi 适配器的注入类型结构一致。 */
type T4HarnessCapabilityOverrides = Pick<
  OrchestrationV2ProviderCapabilities,
  "runtimePolicy" | "approvals"
>;

/** 线程模式选择器只应提供这三种；`auto` 在 T4 Harness 上按 approval-required 运行。 */
export const T4_HARNESS_SUPPORTED_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

/**
 * 覆盖 Pi 的基础能力声明。权限由 T4 注入的扩展在每次工具调用前强制，
 * 因此沿用 Pi 的 client-boundary 边界，而不是声称内核原生支持。
 */
export const T4_HARNESS_CAPABILITY_OVERRIDES = {
  runtimePolicy: { enforcement: "client-boundary" },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
} as const satisfies T4HarnessCapabilityOverrides;

export interface T4HarnessCapabilityDeclaration {
  readonly path: string;
  readonly value: boolean | string;
  /** 证明该声明成立的测试；回放类证明写测试名。 */
  readonly proof: string;
}

/** 能力声明表：每项一行，capabilities.test.ts 为每一行生成一条断言。 */
export const T4_HARNESS_CAPABILITY_DECLARATIONS: ReadonlyArray<T4HarnessCapabilityDeclaration> = [
  {
    path: "runtimePolicy.enforcement",
    value: "client-boundary",
    proof: "permissions.test.ts: every tool call passes through the injected hook first",
  },
  {
    path: "approvals.supportsCommandApproval",
    value: true,
    proof: "permissions.test.ts replay: supervised bash asks",
  },
  {
    path: "approvals.supportsFileReadApproval",
    value: false,
    proof: "permissions.test.ts: read never asks",
  },
  {
    path: "approvals.supportsFileChangeApproval",
    value: true,
    proof: "permissions.test.ts replay: supervised edit asks",
  },
  {
    path: "approvals.supportsApplyPatchApproval",
    value: false,
    proof: "permissions.test.ts: apply_patch is not auto-approved as a file change",
  },
  {
    path: "approvals.approvalsHaveNativeRequestIds",
    value: true,
    proof: "permissions.test.ts: approvals go through Pi's native confirm callback",
  },
  {
    path: "approvals.approvalCallbacksAreLiveOnly",
    value: true,
    proof: "permissions.test.ts: a failed or rejected confirm never approves",
  },
  {
    path: "approvals.approvalsCanOriginateFromSubagents",
    value: false,
    proof: "permissions.test.ts: the hook runs in the main agent loop",
  },
];

/** 读取覆盖对象上的点路径；声明表用它核对声明值没有和对象脱节。 */
export function t4HarnessCapabilityValue(path: string): unknown {
  let current: unknown = T4_HARNESS_CAPABILITY_OVERRIDES;
  for (const segment of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** 驱动注入用；复制一份避免调用方改到共享常量。 */
export function t4HarnessCapabilityOverrides(): T4HarnessCapabilityOverrides {
  return {
    runtimePolicy: { ...T4_HARNESS_CAPABILITY_OVERRIDES.runtimePolicy },
    approvals: { ...T4_HARNESS_CAPABILITY_OVERRIDES.approvals },
  };
}
