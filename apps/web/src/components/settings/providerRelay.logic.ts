// 职责：中转站预设表、CLI 中转环境变量（Base URL 与凭据）的无损读写、手动与已发现模型的集合代数。
// 边界：设置面板的纯逻辑层，只依赖 @t4tools/contracts 的类型；禁止引入 React、DOM、RPC 或读写实例配置。
// 不变量：apply 保留全部非中转环境变量及其顺序与属性，输出按 name 唯一且幂等；
// read(apply(...)) 必须还原草稿意图，keepExistingSecret 为真时绝不丢弃已配置凭据。
import { ProviderDriverKind, type ProviderInstanceEnvironmentVariable } from "@t4tools/contracts";

export type RelayStationProtocol = "openai-chat" | "openai-responses" | "anthropic";

export type RelayStationPresetId =
  | "newapi-openai"
  | "anthropic-relay"
  | "responses-relay"
  | "openrouter"
  | "deepseek"
  | "siliconflow";

export interface RelayStationPreset {
  readonly id: RelayStationPresetId;
  readonly displayName: string;
  readonly protocol: RelayStationProtocol;
  /** 无固定端点的中转站让用户粘贴地址，这里只给出格式示意。 */
  readonly baseUrlPlaceholder: string;
  /** 可直接预填的官方端点；需要用户自填时为 null。 */
  readonly defaultBaseUrl: string | null;
  /** 该预设启动的 CLI。 */
  readonly binaryPath: string;
}

export const RELAY_STATION_PRESETS = [
  {
    id: "newapi-openai",
    displayName: "NewAPI / OneAPI",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://your-relay.example.com/v1",
    defaultBaseUrl: null,
    binaryPath: "pi",
  },
  {
    id: "anthropic-relay",
    displayName: "Anthropic",
    protocol: "anthropic",
    baseUrlPlaceholder: "https://your-relay.example.com",
    defaultBaseUrl: null,
    binaryPath: "claude",
  },
  {
    id: "responses-relay",
    displayName: "OpenAI Responses",
    protocol: "openai-responses",
    baseUrlPlaceholder: "https://your-relay.example.com/v1",
    defaultBaseUrl: null,
    binaryPath: "codex",
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://openrouter.ai/api/v1",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    binaryPath: "pi",
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://api.deepseek.com",
    defaultBaseUrl: "https://api.deepseek.com",
    binaryPath: "pi",
  },
  {
    id: "siliconflow",
    displayName: "SiliconFlow",
    protocol: "openai-chat",
    baseUrlPlaceholder: "https://api.siliconflow.cn/v1",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    binaryPath: "pi",
  },
] as const satisfies ReadonlyArray<RelayStationPreset>;

const CLAUDE_AGENT_DRIVER: ProviderDriverKind = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER: ProviderDriverKind = ProviderDriverKind.make("codex");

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

export function applyCliRelayEnvironment(
  driverKind: ProviderDriverKind | null | undefined,
  existingVariables: EnvironmentVariables | null | undefined,
  draft: CliRelaySettingsDraft,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const variables = existingVariables ?? [];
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

export function parseManualRelayModelInput(rawText: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const fragment of rawText.split(MANUAL_MODEL_SEPARATORS)) {
    const model = fragment.trim();
    if (model.length === 0 || seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }
  return models;
}

const uniqueModels = (models: ReadonlyArray<string>): string[] => {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const model of models) {
    if (seen.has(model)) continue;
    seen.add(model);
    unique.push(model);
  }
  return unique;
};

export function mergeCustomRelayModels(
  existing: ReadonlyArray<string>,
  additions: ReadonlyArray<string>,
): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of [...existing, ...additions]) {
    const model = candidate.trim();
    if (model.length === 0 || seen.has(model)) continue;
    seen.add(model);
    unique.push(model);
  }
  return unique;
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
  const discovered = new Set(discoveredIds);
  return uniqueModels(selectedIds.filter((id) => !discovered.has(id)));
}
