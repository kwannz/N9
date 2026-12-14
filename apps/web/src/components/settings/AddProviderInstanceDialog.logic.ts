import {
  isManagedDriverAllowed,
  ProviderDriverKind,
  type ManagedPolicySummary,
  type ProviderInstanceEnvironmentVariable,
} from "@t4tools/contracts";
import { msg } from "gt-react";

import {
  RELAY_STATION_PRESETS,
  applyCliRelayEnvironment,
  mergeCustomRelayModels,
  type RelayStationPreset,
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

/** 新建 t4 实例时若 Labs 开关尚未开启，随创建一并打开。 */
export function shouldEnableT4HarnessOnCreate(
  driver: ProviderDriverKind,
  t4HarnessEnabled: boolean | undefined,
): boolean {
  return driver === T4_HARNESS_DRIVER_KIND && t4HarnessEnabled !== true;
}

/** 把中转站预设写入 t4 配置草稿，保留其他字段并清理无意义空地址或旧预设官方地址。 */
export function applyRelayStationPreset(
  existingConfig: Readonly<Record<string, unknown>> | undefined,
  preset: RelayStationPreset,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...existingConfig,
    binaryPath: preset.binaryPath,
    protocol: preset.protocol,
  };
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

export function buildCreateProviderInstanceConfig(
  driver: ProviderDriverKind,
  config: Readonly<Record<string, unknown>> | undefined,
  selectedModels: ReadonlyArray<string> = [],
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
  const normalizedModels = mergeCustomRelayModels([], selectedModels);
  if (takesRelayModels && normalizedModels.length > 0) {
    next.customModels = normalizedModels;
    hasConfig = true;
  }

  return hasConfig ? next : undefined;
}

/** 组装新建实例的 environment；CLI 中转草稿非空时通过 applyCliRelayEnvironment 无损注入。 */
export function buildCreateProviderInstanceEnvironment(
  driver: ProviderDriverKind,
  existingEnvironment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  relayBaseUrl: string,
  relayApiKey: string,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const existing = existingEnvironment ?? [];
  const baseUrl = relayBaseUrl.trim();
  const apiKey = relayApiKey.trim();
  const isCliRelayDriver = driver === CLAUDE_AGENT_DRIVER_KIND || driver === CODEX_DRIVER_KIND;
  if (!isCliRelayDriver || (baseUrl.length === 0 && apiKey.length === 0)) {
    return existing;
  }
  return applyCliRelayEnvironment(driver, existing, {
    baseUrl,
    apiKey,
    keepExistingSecret: false,
  });
}
