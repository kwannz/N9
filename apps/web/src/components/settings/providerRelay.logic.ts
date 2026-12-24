// 职责：中转站预设表、CLI 中转环境变量（含 Claude Code 多模型与 DeepSeek 档位）的无损读写、已发现模型过滤与模型代数。
// 边界：设置面板的纯逻辑层，只依赖 @n9tools/contracts 的类型；禁止引入 React、DOM、RPC 或读写实例配置。
// 不变量：apply 保留全部非中转环境变量及其顺序与属性，输出按 name 唯一且幂等；
// read(apply(...)) 还原草稿意图，keepExistingSecret 为真时绝不丢弃已配置凭据。
import {
  BERSERK_GATEWAY_ORIGIN,
  ProviderDriverKind,
  type CustomModelSetting,
  type DiscoveredRelayModel,
  type ModelCapabilities,
  type ProviderInstanceEnvironmentVariable,
  type ProviderRelayDiscoveryProtocol,
} from "@n9tools/contracts";
import { isImageOnlyModelSlug } from "@n9tools/shared/model";

export type RelayStationProtocol = "openai-chat" | "openai-responses" | "anthropic";

export type ThirdPartyRelayRuntime = "claudeAgent" | "n9";

export const DEFAULT_THIRD_PARTY_RELAY_RUNTIME: ThirdPartyRelayRuntime = "claudeAgent";

export type RelayStationPresetId =
  | "newapi-openai"
  | "anthropic-relay"
  | "responses-relay"
  | "openrouter"
  | "deepseek"
  | "siliconflow"
  | "noexp"
  | "berserk";

export interface RelayStationPreset {
  readonly id: RelayStationPresetId;
  readonly displayName: string;
  readonly protocol: RelayStationProtocol;
  /** 无固定端点的中转站让用户粘贴地址，这里只给出格式示意。 */
  readonly baseUrlPlaceholder: string;
  /** 可直接预填的官方端点；需要用户自填时为 null。 */
  readonly defaultBaseUrl: string | null;
  /** 该预设启动的 CLI；三种协议全部由 N9 Harness 的 pi 驱动。 */
  readonly binaryPath: string;
  /** Claude Code 仅支持 Anthropic Messages，Responses 专用预设不提供。 */
  readonly supportsClaudeCode: boolean;
  readonly claudeBaseUrl: string | null;
  readonly claudeBaseUrlPlaceholder: string;
  readonly claudeDefaultModels: ReadonlyArray<string>;
  readonly claudeEffortLevel: string | null;
  readonly claudeAutoCompactWindow: string | null;
  readonly n9DefaultModels: ReadonlyArray<string>;
  /** Codex 只走 Responses；只有确知提供 `/v1/responses` 的固定端点才填，其余为 null。 */
  readonly codexBaseUrl: string | null;
}

const DEEPSEEK_CLAUDE_DEFAULT_EFFORT_LEVEL = "max";
const DEEPSEEK_CLAUDE_DEFAULT_AUTO_COMPACT_WINDOW = "786432";
const DEEPSEEK_CLAUDE_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "deepseek-flash[1m]": 1_000_000,
};

export const RELAY_STATION_PRESETS = [
  // Berserk supports `/v1/messages` (Claude Code) and `/v1/chat/completions` (N9 Harness);
  // default to `deepseek-flash` for prompt understanding.
  {
    id: "berserk",
    displayName: "Berserk",
    protocol: "openai-chat",
    baseUrlPlaceholder: `${BERSERK_GATEWAY_ORIGIN}/v1`,
    defaultBaseUrl: `${BERSERK_GATEWAY_ORIGIN}/v1`,
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: BERSERK_GATEWAY_ORIGIN,
    claudeBaseUrlPlaceholder: BERSERK_GATEWAY_ORIGIN,
    claudeDefaultModels: ["deepseek-flash"],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: ["deepseek-flash"],
    codexBaseUrl: null,
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://api.deepseek.com",
    defaultBaseUrl: "https://api.deepseek.com",
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: "https://api.deepseek.com/anthropic",
    claudeBaseUrlPlaceholder: "https://api.deepseek.com/anthropic",
    claudeDefaultModels: ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"],
    claudeEffortLevel: DEEPSEEK_CLAUDE_DEFAULT_EFFORT_LEVEL,
    claudeAutoCompactWindow: DEEPSEEK_CLAUDE_DEFAULT_AUTO_COMPACT_WINDOW,
    n9DefaultModels: ["deepseek-chat", "deepseek-reasoner"],
    codexBaseUrl: null,
  },
  {
    id: "noexp",
    displayName: "NOEXP",
    protocol: "openai-responses",
    baseUrlPlaceholder: "https://ai.noexp.net/v1",
    defaultBaseUrl: "https://ai.noexp.net/v1",
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: "https://ai.noexp.net",
    claudeBaseUrlPlaceholder: "https://ai.noexp.net",
    claudeDefaultModels: [],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: [],
    codexBaseUrl: "https://ai.noexp.net/v1",
  },
  {
    id: "newapi-openai",
    displayName: "NewAPI / OneAPI",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://your-relay.example.com/v1",
    defaultBaseUrl: null,
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: null,
    claudeBaseUrlPlaceholder: "https://your-relay.example.com",
    claudeDefaultModels: [],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: [],
    codexBaseUrl: null,
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://openrouter.ai/api/v1",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: "https://openrouter.ai/api",
    claudeBaseUrlPlaceholder: "https://openrouter.ai/api",
    claudeDefaultModels: [],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: [],
    codexBaseUrl: null,
  },
  {
    id: "siliconflow",
    displayName: "SiliconFlow",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://api.siliconflow.cn/v1",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: "https://api.siliconflow.cn/anthropic",
    claudeBaseUrlPlaceholder: "https://api.siliconflow.cn/anthropic",
    claudeDefaultModels: [],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: [],
    codexBaseUrl: null,
  },
  {
    id: "anthropic-relay",
    displayName: "Anthropic",
    protocol: "anthropic",
    baseUrlPlaceholder: "https://your-relay.example.com",
    defaultBaseUrl: null,
    binaryPath: "pi",
    supportsClaudeCode: true,
    claudeBaseUrl: null,
    claudeBaseUrlPlaceholder: "https://your-relay.example.com",
    claudeDefaultModels: [],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: [],
    codexBaseUrl: null,
  },
  {
    id: "responses-relay",
    displayName: "OpenAI Responses",
    protocol: "openai-responses",
    baseUrlPlaceholder: "https://your-relay.example.com/v1",
    defaultBaseUrl: null,
    binaryPath: "pi",
    supportsClaudeCode: false,
    claudeBaseUrl: null,
    claudeBaseUrlPlaceholder: "https://your-relay.example.com",
    claudeDefaultModels: [],
    claudeEffortLevel: null,
    claudeAutoCompactWindow: null,
    n9DefaultModels: [],
    codexBaseUrl: null,
  },
] as const satisfies ReadonlyArray<RelayStationPreset>;

export function relayPresetsForRuntime(
  runtime: ThirdPartyRelayRuntime,
): ReadonlyArray<RelayStationPreset> {
  return runtime === "claudeAgent"
    ? RELAY_STATION_PRESETS.filter((preset) => preset.supportsClaudeCode)
    : RELAY_STATION_PRESETS;
}

/** Codex 实例卡片可一键套用的预设：只列有固定 Responses 端点的。 */
export function codexRelayPresets(): ReadonlyArray<RelayStationPreset> {
  return RELAY_STATION_PRESETS.filter((preset) => preset.codexBaseUrl !== null);
}

export function relayPresetBaseUrl(
  preset: RelayStationPreset,
  runtime: ThirdPartyRelayRuntime,
): string | null {
  return runtime === "claudeAgent" ? preset.claudeBaseUrl : preset.defaultBaseUrl;
}

export function relayPresetBaseUrlPlaceholder(
  preset: RelayStationPreset,
  runtime: ThirdPartyRelayRuntime,
): string {
  return runtime === "claudeAgent" ? preset.claudeBaseUrlPlaceholder : preset.baseUrlPlaceholder;
}

export function relayPresetSelectedModels(
  preset: RelayStationPreset,
  runtime: ThirdPartyRelayRuntime,
): ReadonlyArray<string> {
  return runtime === "claudeAgent" ? preset.claudeDefaultModels : preset.n9DefaultModels;
}

export function relayPresetModelMetadata(
  models: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredRelayModel> {
  return uniqueModels(models).flatMap((id): DiscoveredRelayModel[] => {
    if (!Object.hasOwn(DEEPSEEK_CLAUDE_MODEL_CONTEXT_WINDOWS, id)) return [];
    const contextWindow = DEEPSEEK_CLAUDE_MODEL_CONTEXT_WINDOWS[id];
    return contextWindow === undefined ? [] : [{ id, contextWindow }];
  });
}

export const CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "API_TIMEOUT_MS",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
] as const;

const CLAUDE_AGENT_DRIVER: ProviderDriverKind = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER: ProviderDriverKind = ProviderDriverKind.make("codex");
const N9_HARNESS_DRIVER: ProviderDriverKind = ProviderDriverKind.make("n9");
const CLAUDE_MANAGED_ENVIRONMENT_NAME_SET: ReadonlySet<string> = new Set(
  CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES,
);
const CLAUDE_MODEL_ENVIRONMENT_NAMES = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;
const CLAUDE_EFFORT_ENVIRONMENT_NAME = "CLAUDE_CODE_EFFORT_LEVEL";
const CLAUDE_AUTO_COMPACT_ENVIRONMENT_NAME = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const CLAUDE_TIMEOUT_ENVIRONMENT_NAME = "API_TIMEOUT_MS";
const DEEPSEEK_CLAUDE_DEFAULT_TIMEOUT_MS = "600000";
const CLAUDE_NONESSENTIAL_TRAFFIC_ENVIRONMENT_NAME = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
const RELAY_DEFAULT_DISABLE_NONESSENTIAL_TRAFFIC = "1";
const FAST_CLAUDE_MODEL_PATTERN = /haiku|flash|mini|fast|lite|nano/i;

/** DeepSeek 官方域名（含子域）视为 Anthropic 兼容端点，启用其默认推理档位与多模型映射。 */
export function isDeepSeekClaudeRelayUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  return hostname === "api.deepseek.com" || hostname.endsWith(".deepseek.com");
}

export function providerDriverDiscoveryProtocol(
  driverKind: ProviderDriverKind | null | undefined,
  rawProtocol?: string | undefined,
): ProviderRelayDiscoveryProtocol | null {
  if (driverKind === CLAUDE_AGENT_DRIVER) return "anthropic";
  if (driverKind === CODEX_DRIVER) return "openai-responses";
  if (driverKind === N9_HARNESS_DRIVER) {
    return rawProtocol === "anthropic" ||
      rawProtocol === "openai-responses" ||
      rawProtocol === "openai-chat"
      ? rawProtocol
      : "openai-chat";
  }
  return null;
}

interface RelayVariableNames {
  readonly baseUrl: string;
  readonly token: string;
  /** 历史凭据：Claude Code 也认 ANTHROPIC_API_KEY，Codex 只有一个变量。 */
  readonly legacyToken: string | null;
}

const CLAUDE_RELAY_VARIABLES: RelayVariableNames = {
  baseUrl: "ANTHROPIC_BASE_URL",
  token: "ANTHROPIC_AUTH_TOKEN",
  legacyToken: "ANTHROPIC_API_KEY",
};

const CODEX_RELAY_VARIABLES: RelayVariableNames = {
  baseUrl: "OPENAI_BASE_URL",
  token: "OPENAI_API_KEY",
  legacyToken: null,
};

const relayVariableNames = (
  driverKind: ProviderDriverKind | null | undefined,
): RelayVariableNames | null => {
  if (driverKind === CLAUDE_AGENT_DRIVER) return CLAUDE_RELAY_VARIABLES;
  if (driverKind === CODEX_DRIVER) return CODEX_RELAY_VARIABLES;
  return null;
};

type EnvironmentVariables = ReadonlyArray<ProviderInstanceEnvironmentVariable>;

/** 已配置的凭据：明文非空、SecretReference，或服务端已隐藏取值（valueRedacted）。 */
const holdsConfiguredValue = (variable: ProviderInstanceEnvironmentVariable): boolean =>
  variable.valueRedacted === true ||
  typeof variable.value !== "string" ||
  variable.value.trim().length > 0;

const dedupeEnvironmentVariables = (
  variables: EnvironmentVariables,
): ProviderInstanceEnvironmentVariable[] => {
  const seen = new Set<string>();
  const unique: ProviderInstanceEnvironmentVariable[] = [];
  for (const variable of variables) {
    if (seen.has(variable.name)) continue;
    seen.add(variable.name);
    unique.push(variable);
  }
  return unique;
};

export type CliRelayBaseUrlError =
  | "invalid_url"
  | "unsupported_protocol"
  | "embedded_credentials"
  | "query_or_hash";

/** 校验 CLI 中转 Base URL：空串表示清除回退；非空必须是干净的 http(s) 绝对地址。 */
export function cliRelayBaseUrlError(value: string): CliRelayBaseUrlError | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/\s/u.test(trimmed)) return "invalid_url";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "invalid_url";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "unsupported_protocol";
  if (url.username.length > 0 || url.password.length > 0) return "embedded_credentials";
  if (trimmed.includes("?") || trimmed.includes("#")) return "query_or_hash";
  if (url.hostname.length === 0) return "invalid_url";
  return null;
}

export type RelayMissingCredentialGuidance =
  | "save_instance_first"
  | "secret_reference_unresolved"
  | "missing_credentials";

export function relayMissingCredentialGuidance(input: {
  readonly hasInstance: boolean;
  readonly usesSecretReference: boolean;
}): RelayMissingCredentialGuidance {
  if (!input.usesSecretReference) return "missing_credentials";
  return input.hasInstance ? "secret_reference_unresolved" : "save_instance_first";
}

export interface CliRelaySettings {
  /** 未配置时为空串；已保存的值去掉首尾空白。 */
  readonly baseUrl: string;
  readonly hasApiKey: boolean;
}

export interface CliRelaySettingsDraft {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** apiKey 留空时是否沿用已保存的凭据。 */
  readonly keepExistingSecret: boolean;
  /** 多模型列表；省略时保留既有模型环境变量，空数组时移除它们。 */
  readonly models?: ReadonlyArray<string> | undefined;
  readonly effortLevel?: string | undefined;
  readonly autoCompactWindow?: string | undefined;
}

export function readCliRelayEnvironment(
  driverKind: ProviderDriverKind | null | undefined,
  variables: EnvironmentVariables | null | undefined,
): CliRelaySettings {
  const names = relayVariableNames(driverKind);
  if (names === null) return { baseUrl: "", hasApiKey: false };

  let baseUrl = "";
  let hasApiKey = false;
  for (const variable of variables ?? []) {
    if (
      baseUrl.length === 0 &&
      variable.name === names.baseUrl &&
      typeof variable.value === "string"
    ) {
      baseUrl = variable.value.trim();
    }
    if (
      !hasApiKey &&
      (variable.name === names.token || variable.name === names.legacyToken) &&
      holdsConfiguredValue(variable)
    ) {
      hasApiKey = true;
    }
  }
  return { baseUrl, hasApiKey };
}

function resolveClaudeFastModel(
  baseUrl: string,
  models: ReadonlyArray<string>,
  primaryModel: string,
): string {
  const lowerPrimary = primaryModel.toLowerCase();
  const deepSeek = isDeepSeekClaudeRelayUrl(baseUrl) || lowerPrimary.startsWith("deepseek-flash");
  if (deepSeek && (models.includes("deepseek-flash") || lowerPrimary === "deepseek-flash[1m]")) {
    return "deepseek-flash";
  }
  const matching = models.filter((model) => FAST_CLAUDE_MODEL_PATTERN.test(model));
  const preferred = matching.find((model) => !model.toLowerCase().includes("[1m]")) ?? matching[0];
  return preferred ?? primaryModel;
}

const preservedClaudeValue = (
  existing: ProviderInstanceEnvironmentVariable | undefined,
  staleDefault: string,
): ProviderInstanceEnvironmentVariable | undefined => {
  if (existing === undefined) return undefined;
  if (
    typeof existing.value === "string" &&
    existing.value.trim().length > 0 &&
    existing.value.trim() === staleDefault
  ) {
    return undefined;
  }
  return existing;
};

function applyClaudeRelayEnvironment(
  variables: EnvironmentVariables,
  draft: CliRelaySettingsDraft,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();
  const keepExistingSecret = draft.keepExistingSecret && apiKey.length === 0;
  const others: ProviderInstanceEnvironmentVariable[] = [];
  const keptSecrets: ProviderInstanceEnvironmentVariable[] = [];
  const existingManaged = new Map<string, ProviderInstanceEnvironmentVariable>();

  for (const variable of variables) {
    if (CLAUDE_MANAGED_ENVIRONMENT_NAME_SET.has(variable.name)) {
      if (!existingManaged.has(variable.name)) existingManaged.set(variable.name, variable);
      if (
        (variable.name === "ANTHROPIC_AUTH_TOKEN" || variable.name === "ANTHROPIC_API_KEY") &&
        keepExistingSecret &&
        holdsConfiguredValue(variable)
      ) {
        keptSecrets.push(variable);
      }
      continue;
    }
    others.push(variable);
  }

  const existingTimeout = preservedClaudeValue(
    existingManaged.get(CLAUDE_TIMEOUT_ENVIRONMENT_NAME),
    DEEPSEEK_CLAUDE_DEFAULT_TIMEOUT_MS,
  );
  const existingTraffic = existingManaged.get(CLAUDE_NONESSENTIAL_TRAFFIC_ENVIRONMENT_NAME);
  const next = dedupeEnvironmentVariables(others);
  if (baseUrl.length === 0) {
    if (apiKey.length > 0) {
      next.push({ name: "ANTHROPIC_AUTH_TOKEN", value: apiKey, sensitive: true });
    } else if (keepExistingSecret) {
      next.push(...dedupeEnvironmentVariables(keptSecrets));
    }
    // 清除中转只丢托管默认值；用户自定义的超时与流量开关保留。
    const customTraffic = preservedClaudeValue(
      existingTraffic,
      RELAY_DEFAULT_DISABLE_NONESSENTIAL_TRAFFIC,
    );
    if (existingTimeout !== undefined) next.push(existingTimeout);
    if (customTraffic !== undefined) next.push(customTraffic);
    return next;
  }

  next.push({ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false });
  if (apiKey.length > 0) {
    // 写入 ANTHROPIC_AUTH_TOKEN 时丢掉 ANTHROPIC_API_KEY，否则 Claude Code 会在两个凭据间二选一。
    next.push({ name: "ANTHROPIC_AUTH_TOKEN", value: apiKey, sensitive: true });
  } else if (keepExistingSecret) {
    next.push(...dedupeEnvironmentVariables(keptSecrets));
  }
  const models = draft.models === undefined ? undefined : uniqueModels(draft.models);
  if (models === undefined) {
    for (const name of CLAUDE_MODEL_ENVIRONMENT_NAMES) {
      const existing = existingManaged.get(name);
      if (existing !== undefined) next.push(existing);
    }
  } else if (models.length > 0) {
    const primaryModel = models[0]!;
    const fastModel = resolveClaudeFastModel(baseUrl, models, primaryModel);
    next.push(
      { name: "ANTHROPIC_MODEL", value: primaryModel, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", value: primaryModel, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_SONNET_MODEL", value: primaryModel, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: fastModel, sensitive: false },
      { name: "CLAUDE_CODE_SUBAGENT_MODEL", value: fastModel, sensitive: false },
    );
  }

  const deepSeek = isDeepSeekClaudeRelayUrl(baseUrl);
  const effortValue =
    draft.effortLevel?.trim() || (deepSeek ? DEEPSEEK_CLAUDE_DEFAULT_EFFORT_LEVEL : "");
  if (effortValue.length > 0) {
    next.push({ name: CLAUDE_EFFORT_ENVIRONMENT_NAME, value: effortValue, sensitive: false });
  } else if (draft.effortLevel === undefined && !deepSeek) {
    const existing = preservedClaudeValue(
      existingManaged.get(CLAUDE_EFFORT_ENVIRONMENT_NAME),
      DEEPSEEK_CLAUDE_DEFAULT_EFFORT_LEVEL,
    );
    if (existing !== undefined) next.push(existing);
  }

  const compactWindowValue =
    draft.autoCompactWindow?.trim() ||
    (deepSeek ? DEEPSEEK_CLAUDE_DEFAULT_AUTO_COMPACT_WINDOW : "");
  if (compactWindowValue.length > 0) {
    next.push({
      name: CLAUDE_AUTO_COMPACT_ENVIRONMENT_NAME,
      value: compactWindowValue,
      sensitive: false,
    });
  } else if (draft.autoCompactWindow === undefined && !deepSeek) {
    const existing = preservedClaudeValue(
      existingManaged.get(CLAUDE_AUTO_COMPACT_ENVIRONMENT_NAME),
      DEEPSEEK_CLAUDE_DEFAULT_AUTO_COMPACT_WINDOW,
    );
    if (existing !== undefined) next.push(existing);
  }

  if (existingTimeout !== undefined) {
    next.push(existingTimeout);
  } else if (deepSeek) {
    next.push({
      name: CLAUDE_TIMEOUT_ENVIRONMENT_NAME,
      value: DEEPSEEK_CLAUDE_DEFAULT_TIMEOUT_MS,
      sensitive: false,
    });
  }
  next.push(
    existingTraffic ?? {
      name: CLAUDE_NONESSENTIAL_TRAFFIC_ENVIRONMENT_NAME,
      value: RELAY_DEFAULT_DISABLE_NONESSENTIAL_TRAFFIC,
      sensitive: false,
    },
  );

  return next;
}

export function applyCliRelayEnvironment(
  driverKind: ProviderDriverKind | null | undefined,
  existingVariables: EnvironmentVariables | null | undefined,
  draft: CliRelaySettingsDraft,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const variables = existingVariables ?? [];
  if (driverKind === CLAUDE_AGENT_DRIVER) {
    return applyClaudeRelayEnvironment(variables, draft);
  }
  const names = relayVariableNames(driverKind);
  if (names === null) return dedupeEnvironmentVariables(variables);

  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();
  const keepExistingSecret = draft.keepExistingSecret && apiKey.length === 0;
  const others: ProviderInstanceEnvironmentVariable[] = [];
  const keptSecrets: ProviderInstanceEnvironmentVariable[] = [];

  for (const variable of variables) {
    if (variable.name === names.baseUrl) continue;
    if (variable.name === names.token || variable.name === names.legacyToken) {
      if (keepExistingSecret && holdsConfiguredValue(variable)) keptSecrets.push(variable);
      continue;
    }
    others.push(variable);
  }

  const next = dedupeEnvironmentVariables(others);
  if (baseUrl.length > 0) next.push({ name: names.baseUrl, value: baseUrl, sensitive: false });
  if (apiKey.length > 0) {
    // 写入 ANTHROPIC_AUTH_TOKEN 时丢掉 ANTHROPIC_API_KEY，否则 Claude Code 会在两个凭据间二选一。
    next.push({ name: names.token, value: apiKey, sensitive: true });
  } else if (keepExistingSecret) {
    next.push(...dedupeEnvironmentVariables(keptSecrets));
  }
  return next;
}

const MANUAL_MODEL_SEPARATORS = /[\r\n,，;；]+/u;

/** 模型 ID 的唯一归一化：去首尾空白、丢空串、按首次出现顺序去重。 */
const uniqueModels = (models: ReadonlyArray<string>): string[] => {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of models) {
    const model = candidate.trim();
    if (model.length === 0 || seen.has(model)) continue;
    seen.add(model);
    unique.push(model);
  }
  return unique;
};

export function filterDiscoveredRelayModels(
  models: ReadonlyArray<DiscoveredRelayModel>,
  filter: string,
): ReadonlyArray<DiscoveredRelayModel> {
  const normalizedFilter = filter.trim().toLowerCase();
  if (normalizedFilter.length === 0) return models;
  return models.filter((model) => {
    const haystacks = [model.id, model.label, model.ownedBy];
    return haystacks.some(
      (value) => value !== undefined && value.toLowerCase().includes(normalizedFilter),
    );
  });
}

export function parseManualRelayModelInput(rawText: string): string[] {
  return uniqueModels(rawText.split(MANUAL_MODEL_SEPARATORS));
}

export function mergeCustomRelayModels(
  existing: ReadonlyArray<string>,
  additions: ReadonlyArray<string>,
): string[] {
  return uniqueModels([...existing, ...additions]);
}

export function toggleDiscoveredRelayModel(
  selectedIds: ReadonlyArray<string>,
  modelId: string,
): string[] {
  const model = modelId.trim();
  const unique = uniqueModels(selectedIds);
  if (model.length === 0) return unique;
  return unique.includes(model) ? unique.filter((id) => id !== model) : [...unique, model];
}

export function selectAllDiscoveredRelayModels(
  selectedIds: ReadonlyArray<string>,
  discoveredIds: ReadonlyArray<string>,
): string[] {
  return uniqueModels([...selectedIds, ...discoveredIds]);
}

export function clearDiscoveredRelayModels(
  selectedIds: ReadonlyArray<string>,
  discoveredIds: ReadonlyArray<string>,
): string[] {
  const discovered = new Set(uniqueModels(discoveredIds));
  return uniqueModels(selectedIds).filter((id) => !discovered.has(id));
}

export interface RelayCustomModelMetadata {
  readonly slug: string;
  readonly name?: string | null | undefined;
  readonly capabilities?: ModelCapabilities | null | undefined;
  readonly contextWindow?: number | null | undefined;
  readonly supportsTextGeneration?: boolean | null | undefined;
}

export interface MergeRelayCustomModelsInput {
  readonly existingCustomModels?: ReadonlyArray<string | RelayCustomModelMetadata> | undefined;
  readonly selectedSlugs: ReadonlyArray<string>;
  readonly discoveredMetadataById?:
    | ReadonlyMap<string, DiscoveredRelayModel>
    | Readonly<Record<string, DiscoveredRelayModel>>
    | undefined;
}

const positiveContextWindow = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;

const readDiscoveredRelayModel = (
  source: MergeRelayCustomModelsInput["discoveredMetadataById"],
  slug: string,
): DiscoveredRelayModel | undefined => {
  if (source === undefined) return undefined;
  if (source instanceof Map) return source.get(slug);
  return Object.hasOwn(source, slug)
    ? (source as Readonly<Record<string, DiscoveredRelayModel>>)[slug]
    : undefined;
};

interface StoredRelayModelDetails {
  readonly name?: string;
  readonly capabilities?: ModelCapabilities;
  readonly contextWindow?: number;
  readonly supportsTextGeneration?: boolean;
}

const readStoredRelayModels = (
  models: MergeRelayCustomModelsInput["existingCustomModels"],
): Map<string, StoredRelayModelDetails> => {
  const bySlug = new Map<string, StoredRelayModelDetails>();
  for (const model of models ?? []) {
    if (typeof model === "string") {
      const slug = model.trim();
      if (slug.length > 0 && !bySlug.has(slug)) bySlug.set(slug, {});
      continue;
    }
    if (model === null || typeof model !== "object") continue;
    const slug = typeof model.slug === "string" ? model.slug.trim() : "";
    if (slug.length === 0 || bySlug.has(slug)) continue;
    const storedName = typeof model.name === "string" ? model.name : undefined;
    const trimmedName = storedName?.trim() ?? "";
    const name =
      storedName !== undefined && trimmedName.length > 0 && trimmedName !== slug
        ? storedName
        : undefined;
    const capabilities =
      model.capabilities !== null && typeof model.capabilities === "object"
        ? model.capabilities
        : undefined;
    const contextWindow = positiveContextWindow(model.contextWindow);
    const supportsTextGeneration =
      typeof model.supportsTextGeneration === "boolean" ? model.supportsTextGeneration : undefined;
    bySlug.set(slug, {
      ...(name === undefined ? {} : { name }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(supportsTextGeneration === undefined ? {} : { supportsTextGeneration }),
    });
  }
  return bySlug;
};

export function mergeRelayCustomModels({
  existingCustomModels,
  selectedSlugs,
  discoveredMetadataById,
}: MergeRelayCustomModelsInput): CustomModelSetting[] {
  const existingBySlug = readStoredRelayModels(existingCustomModels);
  return uniqueModels(selectedSlugs).map((slug): CustomModelSetting => {
    const existing = existingBySlug.get(slug);
    const discovered = readDiscoveredRelayModel(discoveredMetadataById, slug);
    const discoveredLabel = typeof discovered?.label === "string" ? discovered.label.trim() : "";
    const name =
      existing?.name ??
      (discoveredLabel.length > 0 && discoveredLabel !== slug ? discoveredLabel : undefined);
    const capabilities = existing?.capabilities;
    const contextWindow =
      positiveContextWindow(discovered?.contextWindow) ?? existing?.contextWindow;
    const supportsTextGeneration =
      existing?.supportsTextGeneration ??
      (typeof discovered?.supportsTextGeneration === "boolean"
        ? discovered.supportsTextGeneration
        : isImageOnlyModelSlug(slug)
          ? false
          : undefined);
    if (
      name === undefined &&
      capabilities === undefined &&
      contextWindow === undefined &&
      supportsTextGeneration === undefined
    ) {
      return slug;
    }
    return {
      slug,
      ...(name === undefined ? {} : { name }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(supportsTextGeneration === undefined ? {} : { supportsTextGeneration }),
    };
  });
}
