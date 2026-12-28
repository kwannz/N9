// 职责：没人选过模型时，从本环境的 Agent 里挑一个：新建会话（网页）与独立房间的宿主线程（服务端）共用这一套。
// 边界：只读服务端给出的 Agent 状态与设置，不发请求；显示名、图标等界面字段留在各客户端。
// 不变量：每种 Agent 的默认实例排在自定义实例前；健康的优先，报错、关闭或不可用的绝不选中；一个都没有时返回 null。
import {
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@n9tools/contracts";

/** What choosing an instance reads; clients add their display fields. */
export interface SelectableProviderInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly isDefault: boolean;
  readonly status: ServerProvider["status"];
  readonly models: ServerProvider["models"];
  readonly snapshot: ServerProvider;
}

/**
 * Disabled instances may retain ready status until reconciliation. A warning still offers
 * the models of sub-providers that report no problem of their own.
 */
export function isProviderInstanceHealthy(entry: SelectableProviderInstance): boolean {
  if (!entry.enabled || !entry.isAvailable) return false;
  if (entry.status === "ready") return true;
  if (entry.status !== "warning") return false;
  const usable = new Set(
    entry.snapshot.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [subProvider.name] : [],
    ),
  );
  return entry.models.some(
    (model) => model.subProvider !== undefined && usable.has(model.subProvider),
  );
}

/** Picker order: each driver's default instance first, then its custom instances. */
export function sortProviderInstanceEntries<Entry extends SelectableProviderInstance>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  const kinds = [...new Set(entries.map((entry) => entry.driverKind))];
  return kinds.flatMap((kind) => {
    const bucket = entries.filter((entry) => entry.driverKind === kind);
    return [
      ...bucket.filter((entry) => entry.isDefault),
      ...bucket.filter((entry) => !entry.isDefault),
    ];
  });
}

export function resolveSelectableProviderInstanceEntry<Entry extends SelectableProviderInstance>(
  entries: ReadonlyArray<Entry>,
  instanceId: ProviderInstanceId | undefined,
): Entry | undefined {
  const selectable = entries.filter((entry) => entry.enabled && entry.isAvailable);
  return (
    (instanceId === undefined
      ? undefined
      : selectable.find((entry) => entry.instanceId === instanceId)) ??
    selectable.find(isProviderInstanceHealthy) ??
    selectable.find((entry) => entry.status !== "error")
  );
}

export function defaultProviderInstanceModel(
  entry: Pick<SelectableProviderInstance, "driverKind" | "models">,
): string | undefined {
  return (
    entry.models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    entry.models.find((model) => !model.isCustom)?.slug ??
    entry.models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[entry.driverKind]
  );
}

export function resolveProjectDefaultProviderModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ModelSelection | null {
  const entries = sortProviderInstanceEntries(
    providers.map((snapshot) => ({
      instanceId: snapshot.instanceId,
      driverKind: snapshot.driver,
      enabled: resolveProjectProviderInstanceEnabled(settings, projectId, snapshot.instanceId),
      isAvailable: snapshot.availability !== "unavailable",
      isDefault: snapshot.instanceId === defaultInstanceIdForDriver(snapshot.driver),
      status: snapshot.status,
      models: snapshot.models,
      snapshot,
    })),
  );
  // Matches resolveComposerProviderSelection: the first driver group wins before any other.
  const entry =
    resolveSelectableProviderInstanceEntry(
      entries.filter((candidate) => candidate.driverKind === entries[0]?.driverKind),
      undefined,
    ) ?? resolveSelectableProviderInstanceEntry(entries, undefined);
  const model = entry && defaultProviderInstanceModel(entry);
  return entry && model ? { instanceId: entry.instanceId, model } : null;
}
