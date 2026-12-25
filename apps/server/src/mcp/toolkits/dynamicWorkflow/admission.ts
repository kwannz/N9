// 职责：n9_dynamic_workflow 的准入：Labs 开关与线程 provider 实例的驱动。
// 边界：纯判定，只读设置；实例按默认实例规则解析，不访问磁盘与 provider 进程。
// 不变量：未知实例一律拒绝；/mcp 的工具可见性与每轮的许可提醒从同一份实例解析出发。

import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerSettings,
} from "@n9tools/contracts";

import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";

/**
 * 线程 provider 实例的解析后配置。内置默认实例（Claude、Codex、Pi…）通常不写进
 * `settings.providerInstances`，必须按默认实例规则补出来；未知实例仍返回 undefined，
 * 没有默认实例的驱动（`acpRegistry`）也不会被凭空造出来。
 */
export const dynamicWorkflowInstanceConfig = (
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | undefined => deriveProviderInstanceConfigMap(settings)[instanceId];

/** Labs → Workflows 打开且实例已知即准入；所有驱动（含 Claude）走同一条规则（D14 覆写）。 */
export const dynamicWorkflowAdmitted = (
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): boolean =>
  settings.workflowsEnabled && dynamicWorkflowInstanceConfig(settings, instanceId) !== undefined;
