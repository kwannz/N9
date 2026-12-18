// 职责：把 NOEXP 网关的「分组 + API 密钥 + 模型」纯映射成提供方实例配置，并给出合并与停用规则。
// 边界：纯函数，不触网络与设置存储；NoexpAccount 负责取数与落盘。
// 不变量：实例 id 只由网关、平台对应驱动与分组 id 决定（`noexp-*`/`berserk-*`，与用户自建 id 不相交）；
// 重复合并幂等；配置里唯一的密钥是该分组的 API 密钥。
import {
  type CustomModelSetting,
  GATEWAY_ACCOUNTS,
  type GatewayAccountId,
  gatewayInstancePrefix,
  type DiscoveredRelayModel,
  type NoexpConfiguredGroup,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderRelayDiscoveryProtocol,
} from "@n9tools/contracts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const N9 = ProviderDriverKind.make("n9");

/** 网关经 OpenAI 网关按 Chat Completions 转发的平台。 */
const OPENAI_CHAT_PLATFORMS: ReadonlySet<string> = new Set([
  "grok",
  "kimi",
  "zhipu",
  "deepseek",
  "minimax",
  "opencode_go",
  "command_code",
  "cline",
  "ollama_cloud",
  /** 粘贴的密钥列出的不是 Claude 也不是 GPT 模型时用它。 */
  "openai_compatible",
]);

export interface NoexpPlatformPlan {
  /** 探测 `/models` 与 N9 Harness 共用的线路协议。 */
  readonly protocol: ProviderRelayDiscoveryProtocol;
  readonly cliDriver: ProviderDriverKind | undefined;
}

export function noexpPlatformPlan(platform: string): NoexpPlatformPlan | undefined {
  if (platform === "anthropic") return { protocol: "anthropic", cliDriver: CLAUDE };
  if (platform === "openai") return { protocol: "openai-responses", cliDriver: CODEX };
  if (OPENAI_CHAT_PLATFORMS.has(platform)) return { protocol: "openai-chat", cliDriver: undefined };
  return undefined;
}

/** Anthropic 客户端自己补 `/v1`，其余协议的根地址带 `/v1`。 */
export const noexpBaseUrl = (origin: string, protocol: ProviderRelayDiscoveryProtocol): string =>
  protocol === "anthropic" ? origin : `${origin}/v1`;

export interface NoexpGroupAccess {
  readonly groupId: number;
  readonly groupName: string;
  readonly platform: string;
  readonly apiKey: string;
  readonly models: ReadonlyArray<DiscoveredRelayModel>;
}

const instanceId = (
  gateway: GatewayAccountId,
  driver: ProviderDriverKind,
  groupId: number,
): ProviderInstanceId =>
  ProviderInstanceId.make(
    `${gatewayInstancePrefix(gateway)}${driver === CLAUDE ? "claude" : driver === CODEX ? "codex" : "n9"}-${groupId}`,
  );

const customModels = (models: ReadonlyArray<DiscoveredRelayModel>): CustomModelSetting[] =>
  models.map((model) =>
    model.contextWindow !== undefined && model.contextWindow > 0
      ? { slug: model.id, contextWindow: model.contextWindow }
      : model.id,
  );

const plain = (name: string, value: string): ProviderInstanceEnvironmentVariable => ({
  name,
  value,
  sensitive: false,
});
const secret = (name: string, value: string): ProviderInstanceEnvironmentVariable => ({
  name,
  value,
  sensitive: true,
});

/** 与设置面板 NOEXP 中转预设写出的环境变量同形。 */
const cliEnvironment = (
  driver: ProviderDriverKind,
  origin: string,
  apiKey: string,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> =>
  driver === CLAUDE
    ? [
        plain("ANTHROPIC_BASE_URL", origin),
        secret("ANTHROPIC_AUTH_TOKEN", apiKey),
        plain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
      ]
    : [plain("OPENAI_BASE_URL", `${origin}/v1`), secret("OPENAI_API_KEY", apiKey)];

/** 每次登录都会整体改写的变量；其余用户自加的变量保留。 */
const MANAGED_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
]);

export interface NoexpInstancePlan {
  readonly instances: ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
  readonly configured: ReadonlyArray<NoexpConfiguredGroup>;
}

export function buildNoexpInstances(
  gateway: GatewayAccountId,
  origin: string,
  groups: ReadonlyArray<NoexpGroupAccess>,
): NoexpInstancePlan {
  const instances: Array<readonly [ProviderInstanceId, ProviderInstanceConfig]> = [];
  const configured: NoexpConfiguredGroup[] = [];
  const seen = new Set<number>();
  for (const group of groups) {
    const plan = noexpPlatformPlan(group.platform);
    if (plan === undefined || seen.has(group.groupId)) continue;
    seen.add(group.groupId);
    const displayName = `${GATEWAY_ACCOUNTS[gateway].label} · ${group.groupName}`;
    const models = customModels(group.models);
    const created: Array<{ instanceId: ProviderInstanceId; driver: ProviderDriverKind }> = [];
    if (plan.cliDriver !== undefined) {
      const id = instanceId(gateway, plan.cliDriver, group.groupId);
      instances.push([
        id,
        {
          driver: plan.cliDriver,
          displayName,
          enabled: true,
          environment: cliEnvironment(plan.cliDriver, origin, group.apiKey),
          config:
            plan.cliDriver === CODEX
              ? { setupMode: "existing", customModels: models }
              : { customModels: models },
        },
      ]);
      created.push({ instanceId: id, driver: plan.cliDriver });
    }
    const n9Id = instanceId(gateway, N9, group.groupId);
    instances.push([
      n9Id,
      {
        driver: N9,
        displayName,
        enabled: true,
        config: {
          binaryPath: "pi",
          protocol: plan.protocol,
          baseUrl: noexpBaseUrl(origin, plan.protocol),
          apiKey: group.apiKey,
          customModels: models,
        },
      },
    ]);
    created.push({ instanceId: n9Id, driver: N9 });
    configured.push({
      groupId: group.groupId,
      groupName: group.groupName,
      platform: group.platform,
      models: group.models.map((model) => model.id),
      instances: created,
    });
  }
  return { instances, configured };
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 再次登录时保留用户改过的名称与自加变量/配置，只改写网关托管的字段并重新启用。 */
export const mergeNoexpInstance = (
  existing: ProviderInstanceConfig | undefined,
  next: ProviderInstanceConfig,
): ProviderInstanceConfig => mergeGatewayInstance(existing, next, MANAGED_ENVIRONMENT_NAMES);

/** 网关登录写出的实例的通用合并：`managed` 里的变量整体以 `next` 为准，其余用户改动保留。 */
export function mergeGatewayInstance(
  existing: ProviderInstanceConfig | undefined,
  next: ProviderInstanceConfig,
  managed: ReadonlySet<string>,
): ProviderInstanceConfig {
  if (existing === undefined || existing.driver !== next.driver) return next;
  const { enabled: _staleEnabled, ...existingConfig } = isRecord(existing.config)
    ? existing.config
    : {};
  const { environment: existingEnvironment, ...existingRest } = existing;
  const keptEnvironment = (existingEnvironment ?? []).filter(
    (variable) => !managed.has(variable.name),
  );
  const environment = [...keptEnvironment, ...(next.environment ?? [])];
  const config = { ...existingConfig, ...(isRecord(next.config) ? next.config : {}) };
  const custom = gatewayCustomModelsOf(existing.config);
  return {
    ...existingRest,
    displayName: existing.displayName ?? next.displayName,
    enabled: true,
    ...(environment.length === 0 ? {} : { environment }),
    config:
      custom.length === 0 || !Array.isArray(config.customModels)
        ? config
        : { ...config, customModels: withCustomModels(config.customModels, custom) },
  };
}

/** Instance config key holding the model ids the user added to a gateway group. */
export const GATEWAY_CUSTOM_MODELS_KEY = "gatewayCustomModels";

export function gatewayCustomModelsOf(config: unknown): string[] {
  const value = isRecord(config) ? config[GATEWAY_CUSTOM_MODELS_KEY] : undefined;
  return Array.isArray(value)
    ? value.filter((slug): slug is string => typeof slug === "string" && slug.trim() !== "")
    : [];
}

/** Appends the user's model ids the list does not already hold. */
export function withCustomModels(
  models: ReadonlyArray<CustomModelSetting>,
  custom: ReadonlyArray<string>,
): CustomModelSetting[] {
  const present = new Set(models.map(slugOf));
  return [...models, ...custom.filter((slug) => !present.has(slug))];
}

/** 只停用不删除，用户的逐实例开关与名称都保留；`groupIds` 限定只看这些分组。 */
export function noexpInstancesToDisable(
  gateway: GatewayAccountId,
  current: Readonly<Record<string, ProviderInstanceConfig>>,
  keep: ReadonlySet<string> = new Set(),
  groupIds?: (groupId: number) => boolean,
): ProviderInstanceId[] {
  const pattern = gatewayInstancePattern(gateway);
  return Object.entries(current)
    .filter(([id, instance]) => {
      if (!id.startsWith(gatewayInstancePrefix(gateway))) return false;
      if (keep.has(id) || instance.enabled === false) return false;
      if (groupIds === undefined) return true;
      const match = pattern.exec(id);
      return match !== null && groupIds(Number(match[2]));
    })
    .map(([id]) => ProviderInstanceId.make(id));
}

const slugOf = (model: CustomModelSetting): string =>
  typeof model === "string" ? model : model.slug;

/**
 * 把网关最新的 `/models` 并入实例已存的 customModels：网关还列的条目原样保留（含用户改过的
 * 名称/能力/上下文），新模型按网关顺序追加，网关不再列的丢弃，用户自加的模型 `custom` 始终保留。用户的隐藏与排序偏好按 slug
 * 存在客户端设置里，slug 不变就不受影响。
 */
export function mergeNoexpCustomModels(
  current: ReadonlyArray<CustomModelSetting>,
  discovered: ReadonlyArray<DiscoveredRelayModel>,
  custom: ReadonlyArray<string> = [],
): CustomModelSetting[] {
  const listed = new Set([...discovered.map((model) => model.id), ...custom]);
  const kept = new Set<string>();
  const merged: CustomModelSetting[] = [];
  for (const model of current) {
    const slug = slugOf(model);
    if (!listed.has(slug) || kept.has(slug)) continue;
    kept.add(slug);
    merged.push(model);
  }
  for (const model of customModels(discovered)) {
    const slug = slugOf(model);
    if (kept.has(slug)) continue;
    kept.add(slug);
    merged.push(model);
  }
  return withCustomModels(merged, custom);
}

export const sameCustomModels = (
  left: ReadonlyArray<CustomModelSetting>,
  right: ReadonlyArray<CustomModelSetting>,
): boolean =>
  left.length === right.length &&
  left.every((model, index) => JSON.stringify(model) === JSON.stringify(right[index]));

const gatewayInstancePattern = (gateway: GatewayAccountId): RegExp =>
  new RegExp(`^${gatewayInstancePrefix(gateway)}(claude|codex|n9)-(\\d+)$`, "u");

export interface NoexpGroupInstances {
  readonly groupId: number;
  readonly label: string;
  /** 分组下该网关的所有实例，含已停用的。 */
  readonly instances: ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
  /** 存协议与 Base URL 的 N9 Harness 实例，模型探测用它。 */
  readonly harnessId: ProviderInstanceId | undefined;
  readonly enabled: boolean;
}

/** 按分组 id 归拢该网关的实例；用户自建实例与名字不合规的 id 不参与。 */
export function noexpGroupsOf(
  gateway: GatewayAccountId,
  current: Readonly<Record<string, ProviderInstanceConfig>>,
): NoexpGroupInstances[] {
  const pattern = gatewayInstancePattern(gateway);
  const groups = new Map<
    number,
    {
      instances: Array<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
      harnessId: ProviderInstanceId | undefined;
    }
  >();
  for (const [id, instance] of Object.entries(current)) {
    const match = pattern.exec(id);
    if (match === null) continue;
    const groupId = Number(match[2]);
    if (!Number.isSafeInteger(groupId)) continue;
    const group = groups.get(groupId) ?? { instances: [], harnessId: undefined };
    const instanceId = ProviderInstanceId.make(id);
    group.instances.push([instanceId, instance]);
    if (match[1] === "n9" && instance.driver === N9) group.harnessId = instanceId;
    groups.set(groupId, group);
  }
  return [...groups.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([groupId, group]) => {
      const harness = group.instances.find(([id]) => id === group.harnessId)?.[1];
      return {
        groupId,
        label:
          harness?.displayName ??
          group.instances.find(([, instance]) => instance.displayName)?.[1].displayName ??
          `${GATEWAY_ACCOUNTS[gateway].label} · ${groupId}`,
        instances: group.instances,
        harnessId: group.harnessId,
        enabled: group.instances.some(([, instance]) => instance.enabled !== false),
      };
    });
}

/**
 * 粘贴的密钥没有分组信息，只能看它列出的模型：全是 Claude 走 Anthropic，见到 GPT/o 系列走
 * OpenAI（Codex），其余按 OpenAI 兼容的 Chat Completions。
 */
export function keyPlatformOf(models: ReadonlyArray<DiscoveredRelayModel>): string {
  const ids = models.map((model) => model.id.toLowerCase());
  if (ids.length > 0 && ids.every((id) => id.startsWith("claude"))) return "anthropic";
  if (ids.some((id) => /^(gpt|o\d|codex)/u.test(id))) return "openai";
  return "openai_compatible";
}

/** 分组 Harness 实例存的 Base URL 所属的网关地址；登录时改过地址也能读回。 */
export function gatewayOriginOf(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
}

/** Instance config key holding the masked email of the account that signed the group in. */
export const GATEWAY_ACCOUNT_EMAIL_KEY = "gatewayAccountEmail";

export function gatewayAccountEmailOf(config: unknown): string | undefined {
  const value = isRecord(config) ? config[GATEWAY_ACCOUNT_EMAIL_KEY] : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Keeps the first two characters of the local part, so a shared screen does not show the address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return `${email.slice(0, 2)}***`;
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}

/** 网关 `daily_usage` 中 `month`（`YYYY-MM`）的实际扣费合计；没有逐日数据时为 null。 */
export function noexpMonthSpend(
  daily: ReadonlyArray<{ readonly date: string; readonly actual_cost: number }> | undefined,
  month: string,
): number | null {
  if (daily === undefined) return null;
  return daily
    .filter((day) => day.date.startsWith(month) && Number.isFinite(day.actual_cost))
    .reduce((sum, day) => sum + day.actual_cost, 0);
}
