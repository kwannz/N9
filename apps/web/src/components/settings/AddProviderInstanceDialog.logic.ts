// 职责：添加提供方向导的纯逻辑：驱动筛选、单屏第三方预设切换、模型/环境一步组装与导航校验。
// 边界：只依赖 @t4tools/contracts 与 providerRelay.logic，禁止引入 React、DOM、RPC 或读写实例配置。
// 不变量：预设切换幂等且不泄露旧官方端点；claudeAgent 预设只同步自动压缩窗口；空输入不污染实例结构。
import {
  isManagedDriverAllowed,
  ProviderDriverKind,
  type CustomModelSetting,
  type DiscoveredRelayModel,
  type ManagedPolicySummary,
  type ProviderInstanceEnvironmentVariable,
} from "@t4tools/contracts";
import { msg } from "gt-react";

import {
  RELAY_STATION_PRESETS,
  applyCliRelayEnvironment,
  mergeRelayCustomModels,
  relayPresetBaseUrl,
  type RelayStationPreset,
  type ThirdPartyRelayRuntime,
} from "./providerRelay.logic";

export type WizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number; readonly error: string };

const IDENTITY_STEP = 1;
const ACP_REGISTRY_IDENTITY_STEP = 1;
const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const CLAUDE_AGENT_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const T4_HARNESS_DRIVER_KIND = ProviderDriverKind.make("t4");
const PRESET_DISPLAY_NAMES: ReadonlySet<string> = new Set(
  RELAY_STATION_PRESETS.map((preset) => preset.displayName),
);
const PRESET_DEFAULT_BASE_URLS: ReadonlySet<string> = new Set(
  RELAY_STATION_PRESETS.flatMap((preset) =>
    preset.defaultBaseUrl !== null ? [preset.defaultBaseUrl] : [],
  ),
);
const PRESET_CLAUDE_BASE_URLS: ReadonlySet<string> = new Set(
  RELAY_STATION_PRESETS.flatMap((preset) =>
    preset.claudeBaseUrl !== null ? [preset.claudeBaseUrl] : [],
  ),
);
const PRESET_CLAUDE_AUTO_COMPACT_WINDOWS: ReadonlySet<string> = new Set(
  RELAY_STATION_PRESETS.flatMap((preset) =>
    preset.claudeAutoCompactWindow !== null ? [preset.claudeAutoCompactWindow] : [],
  ),
);

const PROVIDER_STEP = msg({ context: "wizard step" })`Provider`;
const IDENTITY_STEP_LABEL = msg({ context: "wizard step" })`Identity`;

export const ADD_PROVIDER_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Config`,
] as const;
export const ACP_REGISTRY_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Sign in`,
] as const;
export const LOCAL_ACP_WIZARD_STEPS = [PROVIDER_STEP, IDENTITY_STEP_LABEL] as const;

export interface ProviderIdentityDraft {
  readonly label: string;
  readonly accentColor: string;
  readonly instanceIdOverride: string | null;
}

const EMPTY_PROVIDER_IDENTITY_DRAFT: ProviderIdentityDraft = {
  label: "",
  accentColor: "",
  instanceIdOverride: null,
};

function getProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
): ProviderIdentityDraft {
  return drafts[driver] ?? EMPTY_PROVIDER_IDENTITY_DRAFT;
}

export function updateProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
  update: Partial<ProviderIdentityDraft>,
): Record<string, ProviderIdentityDraft> {
  return {
    ...drafts,
    [driver]: { ...getProviderIdentityDraft(drafts, driver), ...update },
  };
}

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, { readonly driver: string; readonly config?: unknown }>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (
      instance.driver !== "acpRegistry" ||
      !instance.config ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.source !== "local" && config.agentId === agentId;
  });
}

export function resolveWizardNavigation(
  currentStep: number,
  requestedStep: number,
  stepCount: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly identityStep?: number;
    readonly prerequisite?: {
      readonly step: number;
      readonly error: string | null;
    };
  },
): WizardNavigation {
  const lastStep = Math.max(0, stepCount - 1);
  const targetStep = Math.max(0, Math.min(lastStep, requestedStep));
  const identityStep = validation.identityStep ?? IDENTITY_STEP;
  const prerequisite = validation.prerequisite;

  if (prerequisite?.error && currentStep <= prerequisite.step && targetStep > prerequisite.step) {
    return {
      kind: "blocked",
      step: Math.min(prerequisite.step, lastStep),
      error: prerequisite.error,
    };
  }

  const movesForwardPastIdentity = currentStep <= identityStep && targetStep > identityStep;

  if (movesForwardPastIdentity && validation.instanceIdError !== null) {
    return {
      kind: "blocked",
      step: Math.min(identityStep, lastStep),
      error: validation.instanceIdError,
    };
  }

  return { kind: "navigate", step: targetStep };
}

export function resolveAcpRegistryWizardNavigation(
  currentStep: number,
  requestedStep: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly selectionError: string | null;
  },
): WizardNavigation {
  return resolveWizardNavigation(currentStep, requestedStep, ACP_REGISTRY_WIZARD_STEPS.length, {
    instanceIdError: validation.instanceIdError,
    identityStep: ACP_REGISTRY_IDENTITY_STEP,
    prerequisite: { step: 0, error: validation.selectionError },
  });
}

/** 添加提供方首屏候选：ACP Registry 走独立入口，其余仅按管理员策略过滤；t4 不再受 Labs 开关隐藏。 */
export function filterAddProviderDriverOptions<
  Option extends { readonly driverKind: ProviderDriverKind },
>(options: ReadonlyArray<Option>, managedPolicy: ManagedPolicySummary | undefined): Option[] {
  return options.filter(
    (option) =>
      option.driverKind !== ACP_REGISTRY_DRIVER_KIND &&
      isManagedDriverAllowed(managedPolicy, option.driverKind),
  );
}

/** 当前选中驱动失效时自动落到首个策略允许的驱动，无可用项时返回 null。 */
export function resolveAddProviderDriverSelection<
  Option extends {
    readonly driverKind: ProviderDriverKind;
    readonly featured?: boolean | undefined;
  },
>(
  options: ReadonlyArray<Option>,
  managedPolicy: ManagedPolicySummary | undefined,
  currentDriver: ProviderDriverKind | null | undefined,
): ProviderDriverKind | null {
  const allowed = filterAddProviderDriverOptions(options, managedPolicy);
  if (
    currentDriver !== null &&
    currentDriver !== undefined &&
    isManagedDriverAllowed(managedPolicy, currentDriver) &&
    (currentDriver === ACP_REGISTRY_DRIVER_KIND ||
      allowed.some((option) => option.driverKind === currentDriver))
  ) {
    return currentDriver;
  }
  const featured = allowed.find((option) => option.featured !== false);
  if (featured !== undefined) return featured.driverKind;
  if (allowed.length > 0) return allowed[0]!.driverKind;
  return isManagedDriverAllowed(managedPolicy, ACP_REGISTRY_DRIVER_KIND)
    ? ACP_REGISTRY_DRIVER_KIND
    : null;
}

/** 新建 t4 实例时若 Labs 开关尚未开启，随创建一并打开。 */
export function shouldEnableT4HarnessOnCreate(
  driver: ProviderDriverKind,
  t4HarnessEnabled: boolean | undefined,
): boolean {
  return driver === T4_HARNESS_DRIVER_KIND && t4HarnessEnabled !== true;
}

export interface RelayPresetSelectionState {
  readonly selectedModelsByDriver: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly relayDraftByDriver: Readonly<Record<string, string>>;
}

/** 切换中转站预设时丢弃当前驱动残留的已选模型与手动草稿，避免旧端点模型跨预设保留。 */
export function resetRelaySelectionForPresetSwitch(
  state: RelayPresetSelectionState,
  driver: string,
): {
  readonly selectedModelsByDriver: Record<string, ReadonlyArray<string>>;
  readonly relayDraftByDriver: Record<string, string>;
} {
  return {
    selectedModelsByDriver: { ...state.selectedModelsByDriver, [driver]: [] },
    relayDraftByDriver: { ...state.relayDraftByDriver, [driver]: "" },
  };
}

/** 把中转站预设写入配置草稿：t4 写协议/端点，claudeAgent 只同步自动压缩窗口并清掉旧预设档位。 */
export function applyRelayStationPreset(
  existingConfig: Readonly<Record<string, unknown>> | undefined,
  preset: RelayStationPreset,
  runtime: ThirdPartyRelayRuntime = "t4",
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existingConfig };
  if (runtime === "claudeAgent") {
    if (preset.claudeAutoCompactWindow !== null) {
      next.autoCompactWindow = preset.claudeAutoCompactWindow;
    } else if (
      typeof next.autoCompactWindow === "string" &&
      PRESET_CLAUDE_AUTO_COMPACT_WINDOWS.has(next.autoCompactWindow.trim())
    ) {
      delete next.autoCompactWindow;
    }
    return next;
  }
  next.binaryPath = preset.binaryPath;
  next.protocol = preset.protocol;
  if (preset.defaultBaseUrl !== null) {
    next.baseUrl = preset.defaultBaseUrl;
  } else if (
    typeof next.baseUrl === "string" &&
    (next.baseUrl.trim().length === 0 || PRESET_DEFAULT_BASE_URLS.has(next.baseUrl.trim()))
  ) {
    delete next.baseUrl;
  }
  return next;
}

export function relayRuntimeForDriver(driver: ProviderDriverKind): ThirdPartyRelayRuntime | null {
  if (driver === CLAUDE_AGENT_DRIVER_KIND) return "claudeAgent";
  if (driver === T4_HARNESS_DRIVER_KIND) return "t4";
  return null;
}

/** 切换预设时预填官方端点；无固定端点的预设清掉上个预设写入的官方地址，保留用户自填地址。 */
export function applyRelayPresetBaseUrl(
  currentBaseUrl: string,
  preset: RelayStationPreset,
  runtime: ThirdPartyRelayRuntime,
): string {
  const presetUrl = relayPresetBaseUrl(preset, runtime);
  if (presetUrl !== null) return presetUrl;
  const trimmed = currentBaseUrl.trim();
  const presetUrls = runtime === "claudeAgent" ? PRESET_CLAUDE_BASE_URLS : PRESET_DEFAULT_BASE_URLS;
  return trimmed.length === 0 || presetUrls.has(trimmed) ? "" : currentBaseUrl;
}

/** 从 Base URL 主机名推导显示名，用于未手动命名时自动预填（如 DeepSeek / OpenRouter）。 */
export function relayLabelFromBaseUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return null;
  let hostname: string;
  try {
    hostname = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (hostname.length === 0) return null;
  if (hostname === "deepseek.com" || hostname.endsWith(".deepseek.com")) return "DeepSeek";
  if (hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai")) return "OpenRouter";
  if (hostname === "siliconflow.cn" || hostname.endsWith(".siliconflow.cn")) return "SiliconFlow";
  if (hostname === "anthropic.com" || hostname.endsWith(".anthropic.com")) return "Anthropic";
  const withoutApiPrefix = hostname.replace(/^api\./u, "");
  return withoutApiPrefix.length > 0 ? withoutApiPrefix : hostname;
}

export function suggestRelayLabelFromBaseUrl(
  currentLabel: string,
  defaultLabel: string,
  baseUrl: string,
): string {
  const trimmed = currentLabel.trim();
  if (trimmed.length > 0 && trimmed !== defaultLabel.trim() && !PRESET_DISPLAY_NAMES.has(trimmed)) {
    return currentLabel;
  }
  return relayLabelFromBaseUrl(baseUrl) ?? currentLabel;
}

/** 只有在用户尚未自定义非默认名称时才把预设名建议为实例标签。 */
export function suggestRelayPresetInstanceLabel(
  currentLabel: string,
  defaultLabel: string,
  preset: RelayStationPreset,
): string {
  const trimmed = currentLabel.trim();
  if (
    trimmed.length === 0 ||
    trimmed === defaultLabel.trim() ||
    PRESET_DISPLAY_NAMES.has(trimmed)
  ) {
    return preset.displayName;
  }
  return currentLabel;
}

export interface BuildCreateProviderInstanceConfigRelayMetadata {
  readonly existingCustomModels?: ReadonlyArray<CustomModelSetting> | undefined;
  readonly discoveredModels?: ReadonlyArray<DiscoveredRelayModel> | undefined;
  readonly discoveredMetadataById?:
    | ReadonlyMap<string, DiscoveredRelayModel>
    | Readonly<Record<string, DiscoveredRelayModel>>
    | undefined;
}

export function buildCreateProviderInstanceConfig(
  driver: ProviderDriverKind,
  config: Readonly<Record<string, unknown>> | undefined,
  selectedModels: ReadonlyArray<string | CustomModelSetting> = [],
  relayMetadata?: BuildCreateProviderInstanceConfigRelayMetadata,
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...config };
  let hasConfig = config !== undefined && Object.keys(config).length > 0;

  if (driver === T4_HARNESS_DRIVER_KIND) {
    const binaryPath = next.binaryPath;
    if (typeof binaryPath !== "string" || binaryPath.trim().length === 0) {
      next.binaryPath = "pi";
      hasConfig = true;
    }
  } else if (driver === CODEX_DRIVER_KIND) {
    next.setupMode = "existing";
    hasConfig = true;
  }

  const takesRelayModels =
    driver === T4_HARNESS_DRIVER_KIND ||
    driver === CLAUDE_AGENT_DRIVER_KIND ||
    driver === CODEX_DRIVER_KIND;
  const selectedSlugs: string[] = [];
  const explicitModels: CustomModelSetting[] = [];
  for (const model of selectedModels) {
    if (typeof model === "string") {
      selectedSlugs.push(model);
    } else {
      selectedSlugs.push(model.slug);
      explicitModels.push(model);
    }
  }
  const discoveredMetadataById =
    relayMetadata?.discoveredMetadataById ??
    (relayMetadata?.discoveredModels === undefined
      ? undefined
      : new Map(relayMetadata.discoveredModels.map((model) => [model.id, model] as const)));
  const mergedModels = mergeRelayCustomModels({
    existingCustomModels: [...explicitModels, ...(relayMetadata?.existingCustomModels ?? [])],
    selectedSlugs,
    discoveredMetadataById,
  });
  if (takesRelayModels && mergedModels.length > 0) {
    next.customModels = mergedModels;
    hasConfig = true;
  }

  return hasConfig ? next : undefined;
}

export interface RelayEnvironmentDraftExtras {
  readonly models?: ReadonlyArray<string> | undefined;
  readonly effortLevel?: string | undefined;
  readonly autoCompactWindow?: string | undefined;
}

/** 组装新建实例的 environment；CLI 中转草稿非空时通过 applyCliRelayEnvironment 无损注入。 */
export function buildCreateProviderInstanceEnvironment(
  driver: ProviderDriverKind,
  existingEnvironment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  relayBaseUrl: string,
  relayApiKey: string,
  relayModelsOrExtras?: ReadonlyArray<string> | RelayEnvironmentDraftExtras,
  maybeExtras?: Omit<RelayEnvironmentDraftExtras, "models">,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const existing = existingEnvironment ?? [];
  const baseUrl = relayBaseUrl.trim();
  const apiKey = relayApiKey.trim();
  const isCliRelayDriver = driver === CLAUDE_AGENT_DRIVER_KIND || driver === CODEX_DRIVER_KIND;
  if (!isCliRelayDriver) return existing;

  const extras: RelayEnvironmentDraftExtras = Array.isArray(relayModelsOrExtras)
    ? { models: relayModelsOrExtras, ...maybeExtras }
    : { ...relayModelsOrExtras, ...maybeExtras };
  const hasExtras =
    extras.models !== undefined ||
    extras.effortLevel !== undefined ||
    extras.autoCompactWindow !== undefined;
  if (baseUrl.length === 0 && apiKey.length === 0 && !hasExtras) return existing;
  return applyCliRelayEnvironment(driver, existing, {
    baseUrl,
    apiKey,
    keepExistingSecret: false,
    ...(extras.models === undefined ? {} : { models: extras.models }),
    ...(extras.effortLevel === undefined ? {} : { effortLevel: extras.effortLevel }),
    ...(extras.autoCompactWindow === undefined
      ? {}
      : { autoCompactWindow: extras.autoCompactWindow }),
  });
}
