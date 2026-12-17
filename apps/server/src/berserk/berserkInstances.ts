// 职责：把 BerserkAPI 网关的「地址 + N9 Key + 模型 + 可选 CA 文件」纯映射成三个提供方实例，并给出合并、停用与回读规则。
// 边界：纯函数，不触网络、文件与设置存储；BerserkAccount 负责取数与落盘。
// 不变量：实例 id 固定为 berserk-claude / berserk-codex / berserk-t4（与 noexp-* 及用户自建 id 不相交）；
// 重复合并幂等；配置里唯一的密钥是该账号的 N9 Key；CA 只以文件路径进入环境变量。
import {
  BERSERK_INSTANCE_ID_PREFIX,
  type CustomModelSetting,
  type DiscoveredRelayModel,
  isBerserkInstanceId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";

import { mergeGatewayInstance } from "../noexp/noexpInstances.ts";

const BERSERK_DISPLAY_NAME = "BerserkAPI";
export const BERSERK_KEY_NAME = "N9";

/**
 * v2 只卖这一个模型；`/v1/models` 与推理一样要求余额 > 0，新注册（余额 0）的 Key 会被 403 拒绝，
 * 此时用它写实例，充值后即可调用，不必先去网页端充值再回来登录。
 */
export const BERSERK_FALLBACK_MODELS: ReadonlyArray<DiscoveredRelayModel> = [
  { id: "deepseek-v4.1-flash" },
];

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const T4 = ProviderDriverKind.make("t4");

export const BERSERK_INSTANCE_IDS = {
  claude: ProviderInstanceId.make(`${BERSERK_INSTANCE_ID_PREFIX}claude`),
  codex: ProviderInstanceId.make(`${BERSERK_INSTANCE_ID_PREFIX}codex`),
  t4: ProviderInstanceId.make(`${BERSERK_INSTANCE_ID_PREFIX}t4`),
} as const;

export interface BerserkAccess {
  readonly origin: string;
  readonly apiKey: string;
  readonly models: ReadonlyArray<DiscoveredRelayModel>;
  /** 额外信任的 CA 证书文件；undefined 表示走系统根证书。 */
  readonly caFilePath: string | undefined;
}

/**
 * Anthropic 客户端自己补 `/v1/messages`，所以 Claude Code 指向 `/anthropic`；其余协议指向 `/v1`。
 * 依赖 v2 恢复 Anthropic 入口（用户决定 2，与 v1 一致）；该切片落地前 berserk-claude 会得到 404。
 */
const berserkAnthropicBaseUrl = (origin: string): string => `${origin}/anthropic`;
export const berserkOpenAiBaseUrl = (origin: string): string => `${origin}/v1`;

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

/** Claude Code 后台任务会用 haiku/sonnet 等别名；网关只认自家模型，全部指到第一个模型。 */
const CLAUDE_MODEL_ALIASES = [
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

/** 每次登录都会整体改写的变量；其余用户自加的变量保留。 */
export const BERSERK_MANAGED_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  ...CLAUDE_MODEL_ALIASES,
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "NODE_EXTRA_CA_CERTS",
  "CODEX_CA_CERTIFICATE",
]);

const customModels = (models: ReadonlyArray<DiscoveredRelayModel>): CustomModelSetting[] =>
  models.map((model) =>
    model.contextWindow !== undefined && model.contextWindow > 0
      ? { slug: model.id, contextWindow: model.contextWindow }
      : model.id,
  );

/** Claude Code、Codex、N9 Harness 三个实例；没有模型时返回空表（调用方据此报错，不写半套配置）。 */
export function buildBerserkInstances(
  access: BerserkAccess,
): ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]> {
  const primary = access.models[0]?.id;
  if (primary === undefined) return [];
  const models = customModels(access.models);
  const nodeCa =
    access.caFilePath === undefined ? [] : [plain("NODE_EXTRA_CA_CERTS", access.caFilePath)];
  return [
    [
      BERSERK_INSTANCE_IDS.claude,
      {
        driver: CLAUDE,
        displayName: BERSERK_DISPLAY_NAME,
        enabled: true,
        environment: [
          plain("ANTHROPIC_BASE_URL", berserkAnthropicBaseUrl(access.origin)),
          secret("ANTHROPIC_AUTH_TOKEN", access.apiKey),
          plain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
          ...CLAUDE_MODEL_ALIASES.map((name) => plain(name, primary)),
          ...nodeCa,
        ],
        config: { customModels: models },
      },
    ],
    [
      BERSERK_INSTANCE_IDS.codex,
      {
        driver: CODEX,
        displayName: BERSERK_DISPLAY_NAME,
        enabled: true,
        environment: [
          plain("OPENAI_BASE_URL", berserkOpenAiBaseUrl(access.origin)),
          secret("OPENAI_API_KEY", access.apiKey),
          ...(access.caFilePath === undefined
            ? []
            : [plain("CODEX_CA_CERTIFICATE", access.caFilePath)]),
        ],
        config: { setupMode: "existing", customModels: models },
      },
    ],
    [
      BERSERK_INSTANCE_IDS.t4,
      {
        driver: T4,
        displayName: BERSERK_DISPLAY_NAME,
        enabled: true,
        ...(nodeCa.length === 0 ? {} : { environment: nodeCa }),
        config: {
          binaryPath: "pi",
          protocol: "openai-chat",
          baseUrl: berserkOpenAiBaseUrl(access.origin),
          apiKey: access.apiKey,
          customModels: models,
        },
      },
    ],
  ];
}

export const mergeBerserkInstance = (
  existing: ProviderInstanceConfig | undefined,
  next: ProviderInstanceConfig,
): ProviderInstanceConfig =>
  mergeGatewayInstance(existing, next, BERSERK_MANAGED_ENVIRONMENT_NAMES);

/** 只停用不删除，用户的逐实例开关与名称都保留。 */
export function berserkInstancesToDisable(
  current: Readonly<Record<string, ProviderInstanceConfig>>,
): ProviderInstanceId[] {
  return Object.entries(current)
    .filter(([id, instance]) => isBerserkInstanceId(id) && instance.enabled !== false)
    .map(([id]) => ProviderInstanceId.make(id));
}

/** 上次登录写进 N9 Harness 实例的网关 origin，停用后仍保留，供再次登录沿用。 */
export function berserkSavedOrigin(
  current: Readonly<Record<string, ProviderInstanceConfig>>,
): string | undefined {
  const config = current[BERSERK_INSTANCE_IDS.t4]?.config;
  const baseUrl =
    typeof config === "object" &&
    config !== null &&
    "baseUrl" in config &&
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : undefined;
  return baseUrl?.endsWith("/v1") ? baseUrl.slice(0, -"/v1".length) : undefined;
}

/** 已登录（至少一个 berserk 实例启用）时的 N9 Harness 实例与它保存的网关 origin。 */
export function berserkSignedIn(current: Readonly<Record<string, ProviderInstanceConfig>>):
  | {
      readonly harness: ProviderInstanceConfig;
      readonly origin: string;
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
    }
  | undefined {
  const entries = Object.entries(current).filter(([id]) => isBerserkInstanceId(id));
  if (!entries.some(([, instance]) => instance.enabled !== false)) return undefined;
  const harness = current[BERSERK_INSTANCE_IDS.t4];
  const origin = berserkSavedOrigin(current);
  if (harness === undefined || origin === undefined) return undefined;
  return { harness, origin, instanceIds: entries.map(([id]) => ProviderInstanceId.make(id)) };
}

/** 北京时间的「今天」：v2 按 Asia/Shanghai 出日账，月花费与查询天数都以它为准。 */
export function shanghaiToday(now: DateTime.Utc): { readonly month: string; readonly day: number } {
  // China has had no daylight saving since 1991, so a fixed +8h shift is exact for any current date.
  const parts = DateTime.toPartsUtc(DateTime.add(now, { hours: 8 }));
  return {
    month: `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}`,
    day: parts.day,
  };
}
