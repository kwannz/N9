// 职责：把 BerserkAPI 网关的「地址 + N9 Key + 模型 + 可选 CA 文件」纯映射成提供方实例，并给出合并、停用与回读规则。
// 边界：纯函数，不触网络、文件与设置存储；BerserkAccount 负责取数与落盘。
// 不变量：只写 berserkapi-n9 / berserkapi-codex / berserkapi-claude（与 noexp-*、berserk-* 及用户自建 id 不相交）；前两个走 `/v1`，
// Claude Code 走 `<origin>/anthropic`；N9 Harness 恒排第一；重复合并幂等；唯一密钥是 N9 Key；CA 只以文件路径进入环境变量。
import {
  BERSERK_HARNESS_INSTANCE_ID,
  BERSERK_INSTANCE_ID_PREFIX,
  berserkSavedGatewayOrigin,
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
const N9 = ProviderDriverKind.make("n9");

export const BERSERK_INSTANCE_IDS = {
  codex: ProviderInstanceId.make(`${BERSERK_INSTANCE_ID_PREFIX}codex`),
  claude: ProviderInstanceId.make(`${BERSERK_INSTANCE_ID_PREFIX}claude`),
  n9: BERSERK_HARNESS_INSTANCE_ID,
} as const;

export interface BerserkAccess {
  readonly origin: string;
  readonly apiKey: string;
  readonly models: ReadonlyArray<DiscoveredRelayModel>;
  /** 额外信任的 CA 证书文件；undefined 表示走系统根证书。 */
  readonly caFilePath: string | undefined;
}

export const berserkOpenAiBaseUrl = (origin: string): string => `${origin}/v1`;
/** Claude Code 自己补 `/v1/messages`，v2 在 `/anthropic/v1/messages` 提供 Anthropic 兼容入口。 */
const berserkAnthropicBaseUrl = (origin: string): string => `${origin}/anthropic`;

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

/** 每次登录都会整体改写的变量；其余用户自加的变量保留。 */
export const BERSERK_MANAGED_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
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

/** N9 Harness、Codex、Claude Code 三个实例（顺序即客户端默认选中顺序）；没有模型时返回空表（调用方据此报错，不写半套配置）。 */
export function buildBerserkInstances(
  access: BerserkAccess,
): ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]> {
  if (access.models.length === 0) return [];
  const models = customModels(access.models);
  const nodeCa =
    access.caFilePath === undefined ? [] : [plain("NODE_EXTRA_CA_CERTS", access.caFilePath)];
  return [
    [
      BERSERK_INSTANCE_IDS.n9,
      {
        driver: N9,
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
      BERSERK_INSTANCE_IDS.claude,
      {
        driver: CLAUDE,
        displayName: BERSERK_DISPLAY_NAME,
        enabled: true,
        // Same shape as the NOEXP Claude Code instance; the adapter pins subagent models to the selection.
        environment: [
          plain("ANTHROPIC_BASE_URL", berserkAnthropicBaseUrl(access.origin)),
          secret("ANTHROPIC_AUTH_TOKEN", access.apiKey),
          plain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
          ...nodeCa,
        ],
        config: { customModels: models },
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
  const harness = current[BERSERK_INSTANCE_IDS.n9];
  const origin = berserkSavedGatewayOrigin(current);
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
