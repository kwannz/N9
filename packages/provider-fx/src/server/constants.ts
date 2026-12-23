/**
 * 职责：fx 的标识、模式、effort 选项与静态能力表，供启动期代码使用。
 * 边界：不得 import adapter 或 acpSupport，否则会把 ACP 运行时带进启动路径。
 * 不变量：adapter 与状态探测共用这些常量，不允许出现第二份副本。
 */
import {
  ProviderDriverKind,
  type OrchestrationV2ProviderCapabilities,
  type ProviderOptionDescriptor,
  type RuntimeMode,
} from "@n9tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@n9tools/provider-acp/server/capabilities";

export const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
/** N9's slug for "Default": the model `fx status` reports, never an fx model id. */
export const FX_DEFAULT_MODEL_SLUG = "default";
export const FX_MODE_CONFIG_ID = "mode";
export const FX_EFFORT_CONFIG_ID = "effort";
export const FX_DEFAULT_EFFORT = "medium";

const FX_EFFORT_LABELS = {
  auto: "Auto",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
} as const;

export const FX_EFFORT_OPTION_DESCRIPTOR: ProviderOptionDescriptor = {
  id: FX_EFFORT_CONFIG_ID,
  label: "Effort",
  type: "select",
  options: Object.entries(FX_EFFORT_LABELS).map(([id, label]) => ({
    id,
    label,
    ...(id === FX_DEFAULT_EFFORT ? { isDefault: true } : {}),
  })),
};

/** Every fx offers these; the provider snapshot adds Full access where `fx status` lists `full-access`. */
export const FX_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
] as const satisfies ReadonlyArray<RuntimeMode>;
/** fx 0.0.14+; fx 0.0.13 has no such mode. */
export const FX_FULL_ACCESS_MODE_ID = "full-access";

/** A model on one fx backend (`gateway`, `google`, `codex`, `grok`, or a configured endpoint's id). */
export interface FxModelChoice {
  readonly backend: string | undefined;
  readonly model: string;
}

/** fx backend ids never contain `:`, so the first one ends the backend. */
export const fxModelSlug = (backend: string, model: string) => `${backend}:${model}`;

export const FxProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canReadThreadSnapshot: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    // fx steers with text only; a steer with attachments restarts the turn.
    activeSteeringAcceptsAttachments: false,
  },
  checkpointing: {
    ...AcpProviderCapabilitiesV2.checkpointing,
    providerCanReadConversationSnapshot: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
