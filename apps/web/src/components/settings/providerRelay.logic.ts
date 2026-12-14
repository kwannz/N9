// 职责：中转站预设表、CLI 中转环境变量（Base URL 与凭据）的无损读写、已发现模型过滤与模型集合代数。
// 边界：设置面板的纯逻辑层，只依赖 @t4tools/contracts 的类型；禁止引入 React、DOM、RPC 或读写实例配置。
// 不变量：apply 保留全部非中转环境变量及其顺序与属性，输出按 name 唯一且幂等；
// read(apply(...)) 必须还原草稿意图，keepExistingSecret 为真时绝不丢弃已配置凭据。
import {
  ProviderDriverKind,
  type CustomModelSetting,
  type DiscoveredRelayModel,
  type ModelCapabilities,
  type ProviderInstanceEnvironmentVariable,
  type ProviderRelayDiscoveryProtocol,
} from "@t4tools/contracts";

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
  /** 该预设启动的 CLI；三种协议全部由 T4 Harness 的 pi 驱动。 */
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
    binaryPath: "pi",
  },
  {
    id: "responses-relay",
    displayName: "OpenAI Responses",
    protocol: "openai-responses",
    baseUrlPlaceholder: "https://your-relay.example.com/v1",
    defaultBaseUrl: null,
    binaryPath: "pi",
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
const T4_HARNESS_DRIVER: ProviderDriverKind = ProviderDriverKind.make("t4");

export function providerDriverDiscoveryProtocol(
  driverKind: ProviderDriverKind | null | undefined,
  rawProtocol?: string | undefined,
): ProviderRelayDiscoveryProtocol | null {
  if (driverKind === CLAUDE_AGENT_DRIVER) return "anthropic";
  if (driverKind === CODEX_DRIVER) return "openai-responses";
  if (driverKind === T4_HARNESS_DRIVER) {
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
    bySlug.set(slug, {
      ...(name === undefined ? {} : { name }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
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
    if (name === undefined && capabilities === undefined && contextWindow === undefined) {
      return slug;
    }
    return {
      slug,
      ...(name === undefined ? {} : { name }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    };
  });
}
