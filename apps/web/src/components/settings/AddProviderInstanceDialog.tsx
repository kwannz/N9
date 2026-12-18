// 职责：添加提供方对话框，含单屏第三方 API 快速配置（内嵌 Claude Code / N9 Harness）与首方账号向导。
// 边界：只编排本地表单状态并调用 useSettings 变更；环境变量与模型合并全部委托给纯逻辑模块。
// 不变量：首方 Codex/Claude/ACP 流程保持三步向导；快速配置只保留 Base URL、API Key、多模型与折叠高级项。
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import { m as resolveMessage } from "~/i18n/messages";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@n9tools/client-runtime/provider-instance-ids";
import { squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
import type { ProviderClientDefinition } from "@n9tools/provider-core/client";
import {
  type AcpRegistrySearchAgent,
  AuthProvidersManageScope,
  ProviderInstanceId,
  ProviderDriverKind,
  type CustomModelSetting,
  type DiscoveredRelayModel,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderRelayDiscoveryProtocol,
  isManagedDriverAllowed,
  isSecretReference,
} from "@n9tools/contracts";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";

import { cn } from "../../lib/utils";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { managedInstanceLocks, useManagedPolicy } from "../../state/managedPolicy";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { ManagedNotice } from "../ManagedPolicy";
import { SecretInput } from "./SecretInput";
import { toastManager } from "../ui/toast";
import { providerClients } from "./providerDriverMeta";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";
import { ProviderSettingsForm, deriveProviderSettingsFields } from "./ProviderSettingsForm";
import { WizardPanel, WizardPopup, WizardHeader, WizardFooter } from "../ui/wizard";
import {
  ADD_PROVIDER_WIZARD_STEPS,
  ACP_REGISTRY_WIZARD_STEPS,
  LOCAL_ACP_WIZARD_STEPS,
  applyRelayPresetBaseUrl,
  applyRelayStationPreset,
  buildCreateProviderInstanceConfig,
  buildCreateProviderInstanceEnvironment,
  filterAddProviderDriverOptions,
  resolveAcpRegistryWizardNavigation,
  resolveAddProviderDriverSelection,
  resetRelaySelectionForPresetSwitch,
  resolveWizardNavigation,
  shouldEnableN9HarnessOnCreate,
  suggestRelayLabelFromBaseUrl,
  suggestRelayPresetInstanceLabel,
  updateProviderIdentityDraft,
  type ProviderIdentityDraft,
  type WizardNavigation,
} from "./AddProviderInstanceDialog.logic";
import {
  DEFAULT_THIRD_PARTY_RELAY_RUNTIME,
  RELAY_STATION_PRESETS,
  cliRelayBaseUrlError,
  mergeCustomRelayModels,
  mergeRelayCustomModels,
  parseManualRelayModelInput,
  providerDriverDiscoveryProtocol,
  relayPresetBaseUrlPlaceholder,
  relayPresetModelMetadata,
  relayPresetSelectedModels,
  relayPresetsForRuntime,
  type RelayStationPreset,
  type RelayStationPresetId,
  type ThirdPartyRelayRuntime,
} from "./providerRelay.logic";
import {
  CliRelayBaseUrlErrorMessage,
  RelayModelDiscoverySection,
} from "./RelayModelDiscoverySection";
import { AddProviderInstanceWizardSteps } from "./AddProviderInstanceWizardSteps";
import { AcpRegistrySearchStep, useAcpRegistrySearch } from "./AcpRegistrySearchStep";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";
import { resolveOfficialAcpRegistryIconUrl } from "./AcpRegistryIcon";
import { AddManagedCodexAccountDialog } from "./CodexSetupSection";
import { MultipleAccountsNote } from "./MultipleAccountsNote";
import { ProviderEnvironmentSection } from "./ProviderInstanceCard";
import { useSecretSources } from "./SecretSourceInput";

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const CLAUDE_AGENT_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const DEFAULT_DRIVER_OPTION = providerClients.definitions[0]!;
const N9_HARNESS_DRIVER_KIND = ProviderDriverKind.make("n9");
const EMPTY_CONFIG_DRAFT: Record<string, unknown> = {};
const EMPTY_SELECTED_MODELS: ReadonlyArray<string> = [];
const EMPTY_CLI_RELAY_DRAFT: { readonly baseUrl: string; readonly apiKey: string } = {
  baseUrl: "",
  apiKey: "",
};
const QUICK_N9_ADVANCED_EXCLUDED_KEYS: ReadonlySet<string> = new Set(["baseUrl", "apiKey"]);
function validateInstanceId(
  id: string,
  existing: ReadonlySet<string>,
  resolve: MessageResolver,
): string | null {
  if (id.length === 0) return resolve(msg("Instance ID is required."));
  if (id.length > 64) return resolve(msg("Instance ID must be 64 characters or fewer."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(
      msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
    );
  }
  if (existing.has(id)) return resolve(msg`An instance named '${{ id }}' already exists.`);
  return null;
}

function ProviderOptionGrid({
  options,
  value,
  disabled,
  onValueChange,
  ...labelProps
}: {
  readonly options: ReadonlyArray<ProviderClientDefinition>;
  readonly value: ProviderDriverKind;
  readonly disabled: boolean;
  readonly onValueChange: (value: string) => void;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
}) {
  return (
    <RadioGroup
      {...labelProps}
      disabled={disabled}
      value={value}
      onValueChange={onValueChange}
      className="grid grid-cols-1 sm:grid-cols-2"
    >
      {options.map((option) => (
        <RadioPrimitive.Root
          key={option.driverKind}
          value={option.driverKind}
          className="relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
        >
          <ProviderInstanceIcon
            driverKind={option.driverKind}
            displayName={option.label}
            iconClassName="size-4"
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {option.label}
          </span>
          <RadioPrimitive.Indicator
            className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
            aria-hidden
          >
            <CheckIcon className="size-3.5 shrink-0" />
          </RadioPrimitive.Indicator>
          {option.badgeLabel ? (
            <Badge variant="warning" size="sm">
              {option.badgeLabel}
            </Badge>
          ) : null}
        </RadioPrimitive.Root>
      ))}
    </RadioGroup>
  );
}

function CliRelayEndpointSection(props: {
  readonly environmentId: EnvironmentId;
  readonly protocol: ProviderRelayDiscoveryProtocol;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly selectedModels: ReadonlyArray<string>;
  readonly onChangeBaseUrl: (value: string) => void;
  readonly onChangeApiKey: (value: string) => void;
  readonly onChangeSelectedModels: (
    models: ReadonlyArray<string>,
    discoveredModels?: ReadonlyArray<DiscoveredRelayModel>,
  ) => void;
  readonly onDiscoveredModelsChange: (models: ReadonlyArray<DiscoveredRelayModel>) => void;
  readonly onDraftInputChange: (value: string) => void;
  readonly onChangeNormalizedBaseUrl: (url: string) => void;
}) {
  const gt = useGT();
  const baseUrlId = useId();
  const apiKeyId = useId();
  const [open, setOpen] = useState(false);
  const baseUrlError = cliRelayBaseUrlError(props.baseUrl);
  return (
    <div className="rounded-lg border border-border/70">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="sm"
              className="w-full justify-between"
            />
          }
        >
          <span>
            <T>Custom relay endpoint (Base URL / API Key)</T>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", open && "rotate-180")}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="grid gap-3 border-t border-border/70 p-3">
            <div className="grid gap-1">
              <label htmlFor={baseUrlId} className="text-xs font-medium text-foreground">
                <T>Base URL</T>
              </label>
              <Input
                id={baseUrlId}
                size="sm"
                value={props.baseUrl}
                onChange={(event) => props.onChangeBaseUrl(event.target.value)}
                placeholder={
                  props.protocol === "anthropic"
                    ? gt`https://api.deepseek.com/anthropic`
                    : gt`https://api.example.com/v1`
                }
                spellCheck={false}
                aria-invalid={baseUrlError !== null || undefined}
              />
              {baseUrlError === null ? null : <CliRelayBaseUrlErrorMessage error={baseUrlError} />}
            </div>
            <div className="grid gap-1">
              <label htmlFor={apiKeyId} className="text-xs font-medium text-foreground">
                <T>API key</T>
              </label>
              <SecretInput
                id={apiKeyId}
                size="sm"
                value={props.apiKey}
                onChange={(event) => props.onChangeApiKey(event.target.value)}
                placeholder={gt`Optional`}
              />
            </div>
            <RelayModelDiscoverySection
              environmentId={props.environmentId}
              protocol={props.protocol}
              baseUrl={props.baseUrl}
              apiKey={props.apiKey.trim().length > 0 ? props.apiKey : undefined}
              selectedModels={props.selectedModels}
              onChangeSelectedModels={props.onChangeSelectedModels}
              onDiscoveredModelsChange={props.onDiscoveredModelsChange}
              onDraftInputChange={props.onDraftInputChange}
              onNormalizedBaseUrl={props.onChangeNormalizedBaseUrl}
            />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

interface AddProviderInstanceDialogProps {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated?: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => void;
  /** Opens with "Show more" expanded, so the ACP Registry search is in view. */
  readonly showMoreProviders?: boolean;
  /** False leaves out the link to connect a ChatGPT account, as the Welcome page does. */
  readonly offerChatGptAccount?: boolean;
}

export function AddProviderInstanceDialog({
  open,
  environmentId,
  environmentLabel,
  onOpenChange,
  onCreated,
  showMoreProviders: initialShowMoreProviders = false,
  offerChatGptAccount = true,
}: AddProviderInstanceDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  const [wizardStep, setWizardStep] = useState(0);
  const [addingChatGptAccount, setAddingChatGptAccount] = useState(false);
  // Drivers the administrator's policy leaves out are not offered at all.
  const managedPolicy = useManagedPolicy(environmentId);
  // N9 Harness is available on the first step even before the Labs setting is on.
  const driverOptions = filterAddProviderDriverOptions(providerClients.definitions, managedPolicy);
  const featuredDriverOptions = driverOptions.filter((option) => option.featured !== false);
  const moreDriverOptions = driverOptions.filter((option) => option.featured === false);
  const acpRegistryAllowed = isManagedDriverAllowed(managedPolicy, ACP_REGISTRY_DRIVER_KIND);
  const [selectedDriver, setDriver] = useState<ProviderDriverKind>(DEFAULT_DRIVER_KIND);
  const hasNoAvailableDrivers = driverOptions.length === 0 && !acpRegistryAllowed;
  const driver =
    resolveAddProviderDriverSelection(providerClients.definitions, managedPolicy, selectedDriver) ??
    selectedDriver;
  const [identityByDriver, setIdentityByDriver] = useState<Record<string, ProviderIdentityDraft>>(
    {},
  );
  const [selectedAcp, setSelectedAcp] = useState<AcpRegistrySearchAgent | null>(null);
  const [localEnvironment, setLocalEnvironment] = useState<
    ReadonlyArray<ProviderInstanceEnvironmentVariable>
  >([]);
  const [isManualAcpConfiguration, setIsManualAcpConfiguration] = useState(false);
  const [showMoreProviders, setShowMoreProviders] = useState(initialShowMoreProviders);
  const [configByDriver, setConfigByDriver] = useState<Record<string, Record<string, unknown>>>({});
  const [selectedModelsByDriver, setSelectedModelsByDriver] = useState<
    Record<string, ReadonlyArray<string>>
  >({});
  const [cliRelayByDriver, setCliRelayByDriver] = useState<
    Record<string, { readonly baseUrl: string; readonly apiKey: string }>
  >({});
  const [relayPlaceholderByDriver, setRelayPlaceholderByDriver] = useState<Record<string, string>>(
    {},
  );
  const [discoveredModelsByDriver, setDiscoveredModelsByDriver] = useState<
    Record<string, ReadonlyArray<DiscoveredRelayModel>>
  >({});
  const [relayDraftByDriver, setRelayDraftByDriver] = useState<Record<string, string>>({});
  const [relayDiscoveryEpochByDriver, setRelayDiscoveryEpochByDriver] = useState<
    Record<string, number>
  >({});
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [createdInstanceId, setCreatedInstanceId] = useState<ProviderInstanceId | null>(null);
  const [quickThirdPartyOpen, setQuickThirdPartyOpen] = useState(false);
  const [quickRelayPresetId, setQuickRelayPresetId] = useState<RelayStationPresetId | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const quickBaseUrlId = useId();
  const quickApiKeyId = useId();

  // Reserve Codex/Claude default ids because they run before configuration; other unconfigured slots are
  // available.
  const existingIds = new Set([
    "codex",
    "claudeAgent",
    ...Object.keys(settings.providerInstances ?? {}),
  ]);

  const driverOption = providerClients.get(driver) ?? DEFAULT_DRIVER_OPTION;
  const isAcpRegistry = driver === ACP_REGISTRY_DRIVER_KIND;
  const showRegistrySearch =
    !createdInstanceId &&
    !addingChatGptAccount &&
    wizardStep === 0 &&
    !(isAcpRegistry && isManualAcpConfiguration);
  // Searches while Show more is closed, so the fold opens on results.
  const registry = useAcpRegistrySearch(environmentId, showRegistrySearch);
  const isPreparingRegistryAgent = registry.preparingId !== null;
  const defaultIdentity: ProviderIdentityDraft = {
    label: driverOption.label,
    accentColor: "",
    instanceIdOverride: null,
  };
  const { label, accentColor, instanceIdOverride } = identityByDriver[driver] ?? defaultIdentity;
  const instanceId =
    instanceIdOverride ??
    deriveAvailableInstanceId(
      (candidateLabel) => {
        const fallback = isAcpRegistry ? `${driver}_custom` : driver;
        if (candidateLabel === driverOption.label) return fallback;
        return deriveInstanceId(driver, candidateLabel) || fallback;
      },
      label,
      existingIds,
    );
  const driverSettingsFields = deriveProviderSettingsFields(driverOption, undefined, m);
  const instanceIdError = validateInstanceId(instanceId, existingIds, m);
  const showInstanceIdError = hasAttemptedSubmit && instanceIdError !== null;
  const identityStep = 1;
  const previewLabel = label.trim() || gt`${{ provider: driverOption.label }} Workspace`;

  const configDraft = configByDriver[driver] ?? EMPTY_CONFIG_DRAFT;
  const selectedModels = selectedModelsByDriver[driver] ?? EMPTY_SELECTED_MODELS;
  const cliRelayDraft = cliRelayByDriver[driver] ?? EMPTY_CLI_RELAY_DRAFT;
  const isN9Harness = driver === N9_HARNESS_DRIVER_KIND;
  const isCliRelayDriver = driver === "claudeAgent" || driver === "codex";
  const cliDiscoveryProtocol = isCliRelayDriver ? providerDriverDiscoveryProtocol(driver) : null;
  const n9DiscoveryProtocol: ProviderRelayDiscoveryProtocol =
    providerDriverDiscoveryProtocol(
      N9_HARNESS_DRIVER_KIND,
      typeof configDraft.protocol === "string" ? configDraft.protocol : undefined,
    ) ?? "openai-chat";
  const n9BaseUrl = typeof configDraft.baseUrl === "string" ? configDraft.baseUrl : "";
  const n9ApiKeyDraft =
    typeof configDraft.apiKey === "string" && configDraft.apiKey.trim().length > 0
      ? configDraft.apiKey
      : undefined;
  const n9UsesSecretReference = isSecretReference(configDraft.apiKey);
  const cliRelayBaseUrlIssue = isCliRelayDriver
    ? cliRelayBaseUrlError(cliRelayDraft.baseUrl)
    : null;
  const n9PresetPlaceholder = relayPlaceholderByDriver[driver] ?? null;
  const claudeAgentAllowed = isManagedDriverAllowed(managedPolicy, CLAUDE_AGENT_DRIVER_KIND);
  const n9HarnessAllowed = isManagedDriverAllowed(managedPolicy, N9_HARNESS_DRIVER_KIND);
  const quickRuntime: ThirdPartyRelayRuntime =
    driver === N9_HARNESS_DRIVER_KIND ? "n9" : "claudeAgent";
  const quickPreset =
    quickRelayPresetId === null
      ? undefined
      : RELAY_STATION_PRESETS.find((preset) => preset.id === quickRelayPresetId);
  const quickBaseUrl = quickRuntime === "claudeAgent" ? cliRelayDraft.baseUrl : n9BaseUrl;
  const quickApiKeyDraft =
    quickRuntime === "claudeAgent" ? cliRelayDraft.apiKey : (n9ApiKeyDraft ?? "");
  const quickBaseUrlIssue = quickThirdPartyOpen ? cliRelayBaseUrlError(quickBaseUrl) : null;
  const quickDiscoveryProtocol: ProviderRelayDiscoveryProtocol =
    quickRuntime === "claudeAgent" ? "anthropic" : n9DiscoveryProtocol;
  const isLocalAcp = isAcpRegistry && isManualAcpConfiguration && configDraft.source === "local";
  const localCommandPath =
    typeof configDraft.commandPath === "string" ? configDraft.commandPath.trim() : "";
  const manualAgentId = typeof configDraft.agentId === "string" ? configDraft.agentId.trim() : "";
  const acpSelectionError = isLocalAcp
    ? localCommandPath.length > 0
      ? null
      : gt`Executable is required.`
    : selectedAcp !== null || (isManualAcpConfiguration && manualAgentId.length > 0)
      ? null
      : gt`Select an ACP or configure one manually.`;
  const wizardStepSummaries = isAcpRegistry
    ? ([
        isLocalAcp ? gt`Local ACP command` : (selectedAcp?.name ?? (manualAgentId || null)),
        previewLabel,
        null,
      ] as const)
    : ([driverOption.label, previewLabel, null] as const);
  const setConfigDraft = (config: Record<string, unknown> | undefined) => {
    setConfigByDriver((existing) => {
      const next = { ...existing };
      if (config === undefined || Object.keys(config).length === 0) {
        delete next[driver];
      } else {
        next[driver] = config;
      }
      return next;
    });
  };
  const openQuickThirdPartySetup = (
    preferredRuntime: ThirdPartyRelayRuntime = DEFAULT_THIRD_PARTY_RELAY_RUNTIME,
  ) => {
    const preferredAllowed =
      preferredRuntime === "claudeAgent" ? claudeAgentAllowed : n9HarnessAllowed;
    const runtime: ThirdPartyRelayRuntime | null = preferredAllowed
      ? preferredRuntime
      : preferredRuntime === "claudeAgent"
        ? n9HarnessAllowed
          ? "n9"
          : null
        : claudeAgentAllowed
          ? "claudeAgent"
          : null;
    if (runtime === null) return;
    const targetDriver =
      runtime === "claudeAgent" ? CLAUDE_AGENT_DRIVER_KIND : N9_HARNESS_DRIVER_KIND;
    setDriver(targetDriver);
    setIsManualAcpConfiguration(false);
    setHasAttemptedSubmit(false);
    setQuickThirdPartyOpen(true);
    setQuickRelayPresetId(null);
    setAdvancedOpen(false);
  };
  const selectDriver = (value: string) => {
    const next = ProviderDriverKind.make(value);
    if (!isManagedDriverAllowed(managedPolicy, next)) return;
    setDriver(next);
    setIsManualAcpConfiguration(false);
    setHasAttemptedSubmit(false);
    if (next === N9_HARNESS_DRIVER_KIND) {
      openQuickThirdPartySetup("n9");
    }
  };
  const setIdentityDraft = (update: Partial<ProviderIdentityDraft>) => {
    setIdentityByDriver((existing) => ({
      ...existing,
      [driver]: { ...(existing[driver] ?? defaultIdentity), ...update },
    }));
  };
  const updateConfigForDriver = (
    targetDriver: ProviderDriverKind,
    update: (current: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    setConfigByDriver((existing) => ({
      ...existing,
      [targetDriver]: update(existing[targetDriver] ?? EMPTY_CONFIG_DRAFT),
    }));
  };
  const updateDiscoveredModels = (models: ReadonlyArray<DiscoveredRelayModel>) => {
    setDiscoveredModelsByDriver((existing) =>
      existing[driver] === models ? existing : { ...existing, [driver]: models },
    );
  };
  const updateRelayDraft = (value: string) => {
    setRelayDraftByDriver((existing) => ({ ...existing, [driver]: value }));
  };
  const updateSelectedModels = (
    models: ReadonlyArray<string>,
    discoveredModels?: ReadonlyArray<DiscoveredRelayModel>,
  ) => {
    setSelectedModelsByDriver((existing) => ({ ...existing, [driver]: models }));
    if (discoveredModels !== undefined) updateDiscoveredModels(discoveredModels);
  };
  const updateCliRelayDraft = (
    patch: Partial<{ readonly baseUrl: string; readonly apiKey: string }>,
  ) => {
    setCliRelayByDriver((existing) => ({
      ...existing,
      [driver]: { ...(existing[driver] ?? EMPTY_CLI_RELAY_DRAFT), ...patch },
    }));
  };
  const handleApplyRelayPreset = (preset: RelayStationPreset) => {
    setConfigByDriver((existing) => ({
      ...existing,
      [driver]: applyRelayStationPreset(existing[driver], preset),
    }));
    setRelayPlaceholderByDriver((existing) => ({
      ...existing,
      [driver]: preset.baseUrlPlaceholder,
    }));
    setRelayDiscoveryEpochByDriver((existing) => ({
      ...existing,
      [driver]: (existing[driver] ?? 0) + 1,
    }));
    setDiscoveredModelsByDriver((existing) => ({ ...existing, [driver]: [] }));
    const resetRelaySelection = resetRelaySelectionForPresetSwitch(
      { selectedModelsByDriver, relayDraftByDriver },
      driver,
    );
    setSelectedModelsByDriver(resetRelaySelection.selectedModelsByDriver);
    setRelayDraftByDriver(resetRelaySelection.relayDraftByDriver);
    const suggestedLabel = suggestRelayPresetInstanceLabel(label, driverOption.label, preset);
    if (suggestedLabel !== label) {
      setIdentityDraft({ label: suggestedLabel });
    }
  };
  const applyQuickPreset = (
    preset: RelayStationPreset,
    runtime: ThirdPartyRelayRuntime,
    currentLabelOverride?: string,
  ) => {
    const targetDriver =
      runtime === "claudeAgent" ? CLAUDE_AGENT_DRIVER_KIND : N9_HARNESS_DRIVER_KIND;
    const targetOption = providerClients.get(targetDriver) ?? DEFAULT_DRIVER_OPTION;
    setQuickRelayPresetId(preset.id);
    setConfigByDriver((existing) => {
      const next = { ...existing };
      const nextConfig = applyRelayStationPreset(existing[targetDriver], preset, runtime);
      if (Object.keys(nextConfig).length === 0) {
        delete next[targetDriver];
      } else {
        next[targetDriver] = nextConfig;
      }
      return next;
    });
    if (runtime === "claudeAgent") {
      setCliRelayByDriver((existing) => {
        const current = existing[targetDriver] ?? EMPTY_CLI_RELAY_DRAFT;
        return {
          ...existing,
          [targetDriver]: {
            baseUrl: applyRelayPresetBaseUrl(current.baseUrl, preset, runtime),
            apiKey: current.apiKey,
          },
        };
      });
    }
    const presetModels = relayPresetSelectedModels(preset, runtime);
    setSelectedModelsByDriver((existing) => ({ ...existing, [targetDriver]: presetModels }));
    setDiscoveredModelsByDriver((existing) => ({
      ...existing,
      [targetDriver]: relayPresetModelMetadata(presetModels),
    }));
    setRelayDraftByDriver((existing) => ({ ...existing, [targetDriver]: "" }));
    setRelayDiscoveryEpochByDriver((existing) => ({
      ...existing,
      [targetDriver]: (existing[targetDriver] ?? 0) + 1,
    }));
    setIdentityByDriver((existing) => {
      const base = existing[targetDriver] ?? {
        label: targetOption.label,
        accentColor: "",
        instanceIdOverride: null,
      };
      const baseLabel = currentLabelOverride ?? base.label;
      const suggested = suggestRelayPresetInstanceLabel(baseLabel, targetOption.label, preset);
      return { ...existing, [targetDriver]: { ...base, label: suggested } };
    });
  };
  const handleQuickRuntimeChange = (runtime: ThirdPartyRelayRuntime) => {
    if (runtime === "claudeAgent" ? !claudeAgentAllowed : !n9HarnessAllowed) return;
    const targetDriver =
      runtime === "claudeAgent" ? CLAUDE_AGENT_DRIVER_KIND : N9_HARNESS_DRIVER_KIND;
    if (targetDriver === driver) return;
    const previousOption = driverOption;
    const previousLabel = label;
    const targetOption = providerClients.get(targetDriver) ?? DEFAULT_DRIVER_OPTION;
    setDriver(targetDriver);
    setHasAttemptedSubmit(false);
    if (quickPreset !== undefined && (runtime === "n9" || quickPreset.supportsClaudeCode)) {
      const targetExisting = identityByDriver[targetDriver];
      const carriedLabel =
        targetExisting?.label ??
        (previousLabel.trim().length > 0 && previousLabel !== previousOption.label
          ? previousLabel
          : targetOption.label);
      applyQuickPreset(quickPreset, runtime, carriedLabel);
      return;
    }
    if (quickPreset !== undefined) setQuickRelayPresetId(null);
    setIdentityByDriver((existing) => {
      if (existing[targetDriver] !== undefined) return existing;
      const carriedLabel =
        previousLabel.trim().length > 0 && previousLabel !== previousOption.label
          ? previousLabel
          : targetOption.label;
      return updateProviderIdentityDraft(existing, targetDriver, { label: carriedLabel });
    });
  };
  const handleQuickBaseUrlChange = (value: string) => {
    if (quickRuntime === "claudeAgent") {
      updateCliRelayDraft({ baseUrl: value });
    } else {
      updateConfigForDriver(N9_HARNESS_DRIVER_KIND, (current) => ({ ...current, baseUrl: value }));
    }
    const suggested = suggestRelayLabelFromBaseUrl(label, driverOption.label, value);
    if (suggested !== label) setIdentityDraft({ label: suggested });
  };
  const handleQuickApiKeyChange = (value: string) => {
    if (quickRuntime === "claudeAgent") {
      updateCliRelayDraft({ apiKey: value });
    } else {
      updateConfigForDriver(N9_HARNESS_DRIVER_KIND, (current) => ({ ...current, apiKey: value }));
    }
  };
  const closeQuickThirdPartySetup = () => {
    setQuickThirdPartyOpen(false);
    setQuickRelayPresetId(null);
    setAdvancedOpen(false);
    setHasAttemptedSubmit(false);
  };
  const handleN9NormalizedBaseUrl = (url: string) => {
    updateConfigForDriver(N9_HARNESS_DRIVER_KIND, (current) => ({ ...current, baseUrl: url }));
  };
  const handleCliNormalizedBaseUrl = (url: string) => {
    updateCliRelayDraft({ baseUrl: url });
  };

  const applyWizardNavigation = (navigation: WizardNavigation) => {
    if (isSaving || isPreparingRegistryAgent || createdInstanceId) return;
    if (hasNoAvailableDrivers || !isManagedDriverAllowed(managedPolicy, driver)) return;
    if (navigation.kind === "blocked") {
      setHasAttemptedSubmit(true);
    }
    if (isAcpRegistry && !isLocalAcp && navigation.kind === "navigate" && navigation.step === 2) {
      void handleSave();
      return;
    }
    setWizardStep(navigation.step);
  };

  const navigateToStep = (requestedStep: number) => {
    applyWizardNavigation(
      isAcpRegistry
        ? isLocalAcp
          ? resolveWizardNavigation(wizardStep, requestedStep, LOCAL_ACP_WIZARD_STEPS.length, {
              instanceIdError,
              prerequisite: { step: 0, error: acpSelectionError },
            })
          : resolveAcpRegistryWizardNavigation(wizardStep, requestedStep, {
              instanceIdError,
              selectionError: acpSelectionError,
            })
        : resolveWizardNavigation(wizardStep, requestedStep, ADD_PROVIDER_WIZARD_STEPS.length, {
            instanceIdError,
          }),
    );
  };

  const handleAcpPrepared = (agent: AcpRegistrySearchAgent) => {
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    const nextLabel = agent.name;
    const registryIconUrl = resolveOfficialAcpRegistryIconUrl(agent.icon);
    const nextInstanceId = deriveAvailableInstanceId(
      (candidateLabel) => deriveInstanceId(ACP_REGISTRY_DRIVER_KIND, candidateLabel),
      nextLabel,
      existingIds,
    );
    setSelectedAcp(agent);
    setIsManualAcpConfiguration(false);
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: nextLabel,
        instanceIdOverride: nextInstanceId,
      }),
    );
    setConfigByDriver((existing) => ({
      ...existing,
      [ACP_REGISTRY_DRIVER_KIND]: {
        agentId: agent.id,
        distribution: "auto",
        ...(registryIconUrl ? { registryIconUrl } : {}),
      },
    }));
    setHasAttemptedSubmit(false);
    setWizardStep(1);
  };

  const handleManualAcpConfiguration = () => {
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    setSelectedAcp(null);
    setIsManualAcpConfiguration(true);
    setConfigByDriver((existing) => {
      const next = { ...existing };
      delete next[ACP_REGISTRY_DRIVER_KIND];
      return next;
    });
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: "",
        instanceIdOverride: null,
      }),
    );
    setHasAttemptedSubmit(false);
  };

  const handleLocalAcpConfiguration = () => {
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    setSelectedAcp(null);
    setIsManualAcpConfiguration(true);
    setConfigByDriver((existing) => ({
      ...existing,
      [ACP_REGISTRY_DRIVER_KIND]: { source: "local", commandArgs: [] },
    }));
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: gt`Local ACP`,
        instanceIdOverride: null,
      }),
    );
    setLocalEnvironment([]);
    setHasAttemptedSubmit(false);
  };

  // A policy that owns this driver's launch settings also rules out ChatGPT's own runtime.
  const driverLocks = managedInstanceLocks(managedPolicy, driver, m);

  // `signIn` moves on to the new instance's sign-in instead of closing, as Sign in to Codex does.
  const handleSave = async ({ signIn = false } = {}) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    if (isSaving || createdInstanceId) return;
    setHasAttemptedSubmit(true);
    if (
      hasNoAvailableDrivers ||
      !isManagedDriverAllowed(managedPolicy, driver) ||
      cliRelayBaseUrlIssue !== null ||
      quickBaseUrlIssue !== null ||
      instanceIdError !== null ||
      (isAcpRegistry && acpSelectionError !== null)
    )
      return;

    const pendingManualModels = parseManualRelayModelInput(relayDraftByDriver[driver] ?? "");
    const effectiveSelectedModels = mergeCustomRelayModels(selectedModels, pendingManualModels);
    const discoveredModels = discoveredModelsByDriver[driver] ?? [];
    const existingCustomModels = configByDriver[driver]?.customModels;
    const mergedCustomModels = mergeRelayCustomModels({
      ...(Array.isArray(existingCustomModels)
        ? { existingCustomModels: existingCustomModels as ReadonlyArray<CustomModelSetting> }
        : {}),
      selectedSlugs: effectiveSelectedModels,
      discoveredMetadataById: new Map(discoveredModels.map((model) => [model.id, model] as const)),
    });
    const config = buildCreateProviderInstanceConfig(
      driver,
      configByDriver[driver],
      mergedCustomModels,
    );
    const configAutoCompactWindow =
      typeof config?.autoCompactWindow === "string" && config.autoCompactWindow.trim().length > 0
        ? config.autoCompactWindow
        : undefined;
    const environment = buildCreateProviderInstanceEnvironment(
      driver,
      isLocalAcp ? localEnvironment : undefined,
      cliRelayDraft.baseUrl,
      cliRelayDraft.apiKey,
      driver === CLAUDE_AGENT_DRIVER_KIND
        ? {
            models: effectiveSelectedModels,
            ...(configAutoCompactWindow === undefined
              ? {}
              : { autoCompactWindow: configAutoCompactWindow }),
          }
        : undefined,
    );
    const normalizedAccentColor = normalizeProviderAccentColor(accentColor);

    const nextInstance: ProviderInstanceConfig = {
      driver,
      enabled: true,
      ...(label.trim().length > 0 ? { displayName: label.trim() } : {}),
      ...(normalizedAccentColor ? { accentColor: normalizedAccentColor } : {}),
      ...(config !== undefined ? { config } : {}),
      ...(environment.length > 0 ? { environment } : {}),
    };
    const brandedId = ProviderInstanceId.make(instanceId);
    setIsSaving(true);
    if (shouldEnableN9HarnessOnCreate(driver, settings.n9HarnessEnabled)) {
      const enabled = await new Promise<boolean>((resolve) => {
        updateSettings(
          { n9HarnessEnabled: true },
          { onSaved: () => resolve(true), onFailed: () => resolve(false) },
        );
      });
      if (!enabled) {
        setIsSaving(false);
        toastManager.add({
          type: "error",
          title: gt`Could not enable N9 Harness`,
          description: gt`The settings update failed.`,
        });
        return;
      }
    }
    const result = await persistProviderInstance({
      operation: "create",
      instanceId: brandedId,
      instance: nextInstance,
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setIsSaving(false);
      toastManager.add({
        type: "error",
        title: gt`Could not add provider instance`,
        description:
          thrownErrorMessage(error, resolveMessage) ?? m(msg("The settings update failed.")),
      });
      return;
    }
    onCreated?.(brandedId, driver);
    if (signIn || (isAcpRegistry && !isLocalAcp)) {
      setCreatedInstanceId(brandedId);
      setIsSaving(false);
      setWizardStep(2);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Provider instance added`,
      description: gt`${{ provider: driverOption.label }} instance '${{ instanceId }}' was added.`,
    });
    onOpenChange(false);
  };
  const handleIdentityKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.defaultPrevented || e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing) return;
    if (e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    if (isAcpRegistry) void handleSave();
    else navigateToStep(wizardStep + 1);
  };

  if (addingChatGptAccount) {
    return (
      <AddManagedCodexAccountDialog
        environmentId={environmentId}
        onClose={() => onOpenChange(false)}
        onAccountCreated={(instanceId) => onCreated?.(instanceId, ProviderDriverKind.make("codex"))}
      />
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <WizardPopup size="wide">
        <WizardHeader
          title={quickThirdPartyOpen ? gt`Third-party API / custom models` : gt`Add provider`}
          description={
            <T>
              Add an account or configure a provider on <Var>{environmentLabel}</Var>.
            </T>
          }
        >
          {quickThirdPartyOpen ? null : isAcpRegistry ? (
            <AddProviderInstanceWizardSteps
              currentStep={wizardStep}
              summaries={wizardStepSummaries}
              instanceIdError={instanceIdError}
              steps={isLocalAcp ? LOCAL_ACP_WIZARD_STEPS : ACP_REGISTRY_WIZARD_STEPS}
              disabled={
                isSaving ||
                isPreparingRegistryAgent ||
                createdInstanceId !== null ||
                hasNoAvailableDrivers
              }
              identityStep={1}
              prerequisite={{ step: 0, error: acpSelectionError }}
              onNavigation={applyWizardNavigation}
            />
          ) : (
            <AddProviderInstanceWizardSteps
              currentStep={wizardStep}
              summaries={wizardStepSummaries}
              instanceIdError={instanceIdError}
              disabled={isSaving || isPreparingRegistryAgent || hasNoAvailableDrivers}
              onNavigation={applyWizardNavigation}
            />
          )}
        </WizardHeader>

        {createdInstanceId ? (
          <ProviderWizardAuthenticationStep
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={createdInstanceId}
            onFinish={() => onOpenChange(false)}
          />
        ) : quickThirdPartyOpen ? (
          <>
            <WizardPanel>
              <div className="grid gap-4">
                <div className="grid gap-2">
                  <p className="text-xs font-medium text-foreground">
                    <T>Quick presets</T>
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {relayPresetsForRuntime(quickRuntime).map((preset) => (
                      <Button
                        key={preset.id}
                        type="button"
                        size="xs"
                        variant={quickRelayPresetId === preset.id ? "default" : "outline"}
                        disabled={isSaving}
                        onClick={() => applyQuickPreset(preset, quickRuntime)}
                      >
                        {preset.displayName}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="grid gap-1.5">
                  <p className="text-xs font-medium text-foreground">
                    <T>Provider engine</T>
                  </p>
                  <div
                    role="group"
                    aria-label={gt`Provider engine`}
                    className="grid grid-cols-2 gap-1 rounded-lg bg-muted/40 p-1"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={quickRuntime === "claudeAgent" ? "default" : "ghost"}
                      disabled={!claudeAgentAllowed || isSaving}
                      onClick={() => handleQuickRuntimeChange("claudeAgent")}
                    >
                      <T>Claude Code (recommended)</T>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={quickRuntime === "n9" ? "default" : "ghost"}
                      disabled={!n9HarnessAllowed || isSaving}
                      onClick={() => handleQuickRuntimeChange("n9")}
                    >
                      <T>N9 Harness</T>
                    </Button>
                  </div>
                </div>

                <div className="grid gap-1">
                  <label htmlFor={quickBaseUrlId} className="text-xs font-medium text-foreground">
                    <T>Base URL</T>
                  </label>
                  <Input
                    id={quickBaseUrlId}
                    size="sm"
                    value={quickBaseUrl}
                    onChange={(event) => handleQuickBaseUrlChange(event.target.value)}
                    placeholder={
                      quickPreset !== undefined
                        ? relayPresetBaseUrlPlaceholder(quickPreset, quickRuntime)
                        : quickRuntime === "claudeAgent"
                          ? gt`https://api.deepseek.com/anthropic`
                          : gt`https://api.deepseek.com`
                    }
                    spellCheck={false}
                    aria-invalid={quickBaseUrlIssue !== null || undefined}
                  />
                  {quickBaseUrlIssue === null ? null : (
                    <CliRelayBaseUrlErrorMessage error={quickBaseUrlIssue} />
                  )}
                </div>

                <div className="grid gap-1">
                  <label htmlFor={quickApiKeyId} className="text-xs font-medium text-foreground">
                    <T>API key</T>
                  </label>
                  <SecretInput
                    id={quickApiKeyId}
                    size="sm"
                    value={quickApiKeyDraft}
                    onChange={(event) => handleQuickApiKeyChange(event.target.value)}
                    placeholder={gt`Optional`}
                  />
                </div>

                <div className="grid gap-2 rounded-lg border border-border/70 p-3">
                  <p className="text-xs font-medium text-foreground">
                    <T>Models</T>
                  </p>
                  <RelayModelDiscoverySection
                    key={`quick-relay-${quickRuntime}-${quickRelayPresetId ?? "custom"}-${relayDiscoveryEpochByDriver[driver] ?? 0}`}
                    environmentId={environmentId}
                    protocol={quickDiscoveryProtocol}
                    baseUrl={quickBaseUrl}
                    apiKey={quickApiKeyDraft.trim().length > 0 ? quickApiKeyDraft : undefined}
                    usesSecretReference={quickRuntime === "n9" && n9UsesSecretReference}
                    selectedModels={selectedModels}
                    onChangeSelectedModels={updateSelectedModels}
                    onDiscoveredModelsChange={updateDiscoveredModels}
                    onDraftInputChange={updateRelayDraft}
                    onNormalizedBaseUrl={
                      quickRuntime === "claudeAgent"
                        ? handleCliNormalizedBaseUrl
                        : handleN9NormalizedBaseUrl
                    }
                  />
                </div>

                <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
                  <CollapsibleTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost-muted"
                        size="sm"
                        className="w-full justify-between"
                      />
                    }
                  >
                    <span>
                      <T>Advanced</T>
                    </span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn("size-3.5 transition-transform", advancedOpen && "rotate-180")}
                    />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="grid gap-3 border-t border-border/70 pt-3">
                      <SettingsGroup variant="plain">
                        <SettingsRow
                          title={
                            <label htmlFor="add-provider-label">
                              {gt({ context: "noun, display name" })`Label`}
                            </label>
                          }
                          description={
                            <span id="add-provider-label-description">
                              <T>Shown in the provider list.</T>
                            </span>
                          }
                          control={
                            <Input
                              id="add-provider-label"
                              aria-describedby="add-provider-label-description"
                              size="sm"
                              className="w-full @min-[32rem]/settings-row:w-56"
                              placeholder={gt`e.g. Work`}
                              value={label}
                              onChange={(event) => setIdentityDraft({ label: event.target.value })}
                              onKeyDown={handleIdentityKeyDown}
                            />
                          }
                        />
                        <SettingsRow
                          title={
                            <label htmlFor="add-provider-instance-id">
                              <T>Instance ID</T>
                            </label>
                          }
                          description={
                            <span id="add-provider-instance-id-description">
                              <T>Letters, digits, '-', or '_'.</T>
                            </span>
                          }
                          status={
                            showInstanceIdError ? (
                              <span
                                id="add-provider-instance-id-error"
                                role="alert"
                                className="text-destructive"
                              >
                                {instanceIdError}
                              </span>
                            ) : undefined
                          }
                          control={
                            <Input
                              id="add-provider-instance-id"
                              aria-describedby={
                                showInstanceIdError
                                  ? "add-provider-instance-id-description add-provider-instance-id-error"
                                  : "add-provider-instance-id-description"
                              }
                              size="sm"
                              className="w-full @min-[32rem]/settings-row:w-56"
                              placeholder={`${driver}_work`}
                              value={instanceId}
                              onChange={(event) => {
                                setIdentityDraft({ instanceIdOverride: event.target.value });
                              }}
                              onKeyDown={handleIdentityKeyDown}
                              aria-invalid={showInstanceIdError}
                            />
                          }
                        />
                        <SettingsRow
                          title={gt`Accent color`}
                          description={gt`Optional marker shown in the picker.`}
                          control={
                            <ProviderAccentColorPicker
                              displayName={label || driverOption.label}
                              value={accentColor || undefined}
                              onCommit={(value) => setIdentityDraft({ accentColor: value })}
                              layout="inline"
                            />
                          }
                        />
                      </SettingsGroup>
                      <SettingsGroup variant="plain">
                        <ProviderSettingsForm
                          definition={driverOption}
                          value={configDraft}
                          idPrefix={`add-provider-${driver}-quick`}
                          variant="settings"
                          onChange={setConfigDraft}
                          managed={
                            driverLocks && {
                              keys: driverLocks.configKeys,
                              reason: driverLocks.reason,
                            }
                          }
                          environmentId={environmentId}
                          excludeKeys={
                            quickRuntime === "n9" ? QUICK_N9_ADVANCED_EXCLUDED_KEYS : undefined
                          }
                        />
                      </SettingsGroup>
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              </div>
            </WizardPanel>

            <WizardFooter>
              <Button
                variant="outline"
                size="sm"
                disabled={isSaving}
                onClick={closeQuickThirdPartySetup}
              >
                {gt`Back`}
              </Button>
              <Button
                size="sm"
                disabled={
                  isSaving ||
                  !canManageProviders ||
                  hasNoAvailableDrivers ||
                  cliRelayBaseUrlIssue !== null ||
                  quickBaseUrlIssue !== null
                }
                onClick={() => void handleSave()}
              >
                {isSaving ? gt`Adding...` : gt`Add instance`}
              </Button>
            </WizardFooter>
          </>
        ) : (
          <>
            <WizardPanel className={cn(isAcpRegistry && wizardStep === identityStep && "min-h-72")}>
              {hasNoAvailableDrivers ? (
                <ManagedNotice>
                  <T>
                    No provider drivers are available on this environment. Ask an administrator to
                    allow a provider.
                  </T>
                </ManagedNotice>
              ) : (
                <>
                  {wizardStep === 0 ? (
                    <div className="mb-4">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm-multiline"
                        className="w-full justify-between"
                        disabled={isSaving}
                        onClick={() => openQuickThirdPartySetup("claudeAgent")}
                      >
                        <span className="min-w-0 truncate">
                          <T>
                            Third-party API / custom models (Berserk · DeepSeek · NewAPI ·
                            OpenRouter · embedded Claude Code)
                          </T>
                        </span>
                        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
                      </Button>
                    </div>
                  ) : null}
                  <div className={cn("grid gap-2", wizardStep !== 0 && "hidden")}>
                    <div
                      id="add-instance-driver-label"
                      className="text-sm font-medium text-foreground"
                    >
                      {gt({ context: "wizard step" })`Provider`}
                    </div>
                    <ProviderOptionGrid
                      options={featuredDriverOptions}
                      value={driver}
                      disabled={isPreparingRegistryAgent}
                      onValueChange={selectDriver}
                      aria-labelledby="add-instance-driver-label"
                    />
                    <MultipleAccountsNote environmentId={environmentId} driver={driver} />
                    {driver === "claudeAgent" ? (
                      <Button
                        variant="outline"
                        size="xs"
                        className="w-fit"
                        disabled={isSaving}
                        onClick={() => openQuickThirdPartySetup("claudeAgent")}
                      >
                        <T>Set up third-party API (embedded Claude Code)</T>
                      </Button>
                    ) : null}
                    {offerChatGptAccount &&
                    driver === "codex" &&
                    !driverLocks?.configKeys.has("setupMode") ? (
                      <Button
                        variant="ghost-muted"
                        size="xs"
                        className="w-fit"
                        onClick={() => setAddingChatGptAccount(true)}
                      >
                        <T>Connect a ChatGPT account instead</T>
                      </Button>
                    ) : null}
                  </div>

                  {wizardStep === 0 && (moreDriverOptions.length > 0 || acpRegistryAllowed) ? (
                    <Collapsible open={showMoreProviders} onOpenChange={setShowMoreProviders}>
                      <div className="flex pt-2">
                        <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
                          {showMoreProviders ? gt`Show less` : gt`Show more`}
                          <ChevronDownIcon
                            aria-hidden
                            className={cn(
                              "transition-transform",
                              showMoreProviders && "rotate-180",
                            )}
                          />
                        </CollapsibleTrigger>
                      </div>
                      {/* WizardPanel already animates its height, so the fold opens without its own. */}
                      <CollapsiblePanel animate={false}>
                        <div className="space-y-4 pt-4">
                          <ProviderOptionGrid
                            options={moreDriverOptions}
                            value={driver}
                            disabled={isPreparingRegistryAgent}
                            onValueChange={selectDriver}
                            aria-label={gt`More providers`}
                          />
                          {!acpRegistryAllowed ? null : (
                            <div className="flex items-center gap-3 text-xs text-muted-foreground">
                              <div aria-hidden className="flex-1 border-t border-border/70" />
                              <span>
                                <T>Or choose from ACP Registry</T>
                              </span>
                              <div aria-hidden className="flex-1 border-t border-border/70" />
                            </div>
                          )}
                          {!acpRegistryAllowed ? null : isAcpRegistry &&
                            isManualAcpConfiguration ? (
                            <div className="grid gap-4">
                              <div className="flex items-start justify-between gap-3">
                                <div>
                                  <h3 className="text-sm font-medium text-foreground">
                                    {isLocalAcp ? gt`Local ACP command` : gt`Enter manually`}
                                  </h3>
                                  <p className="mt-0.5 text-xs text-muted-foreground">
                                    {isLocalAcp
                                      ? gt`Run an installed ACP executable on ${{ environment: environmentLabel }}.`
                                      : gt`Enter an official registry ID and any local executable or auth override.`}
                                  </p>
                                </div>
                                <Button
                                  onClick={() => {
                                    setIsManualAcpConfiguration(false);
                                    setHasAttemptedSubmit(false);
                                  }}
                                  size="xs"
                                  variant="ghost"
                                >
                                  <T>Search registry</T>
                                </Button>
                              </div>
                              <SettingsGroup variant="plain">
                                <ProviderSettingsForm
                                  definition={driverOption}
                                  value={configDraft}
                                  idPrefix="add-provider-acpRegistry-manual"
                                  variant="settings"
                                  onChange={setConfigDraft}
                                  environmentId={environmentId}
                                />
                                {isLocalAcp ? (
                                  <ProviderEnvironmentSection
                                    environment={localEnvironment}
                                    onChange={setLocalEnvironment}
                                    secretSources={secretSources}
                                    environmentId={environmentId}
                                  />
                                ) : null}
                              </SettingsGroup>
                              {isAcpRegistry && hasAttemptedSubmit && acpSelectionError ? (
                                <p className="text-2xs text-destructive">{acpSelectionError}</p>
                              ) : null}
                            </div>
                          ) : (
                            <>
                              <AcpRegistrySearchStep
                                environmentId={environmentId}
                                registry={registry}
                                providerInstances={settings.providerInstances}
                                onPrepared={handleAcpPrepared}
                                onManualConfiguration={handleManualAcpConfiguration}
                                onLocalConfiguration={handleLocalAcpConfiguration}
                              />
                              {isAcpRegistry && hasAttemptedSubmit && acpSelectionError ? (
                                <p className="mt-2 text-2xs text-destructive">
                                  {acpSelectionError}
                                </p>
                              ) : null}
                            </>
                          )}
                        </div>
                      </CollapsiblePanel>
                    </Collapsible>
                  ) : null}
                </>
              )}

              {isAcpRegistry && wizardStep === 1 && selectedAcp ? (
                <div className="mb-4 flex items-start justify-between gap-3 border-b border-border/70 pb-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {selectedAcp.name}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      v{selectedAcp.version} · {selectedAcp.distribution}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2 text-2xs">
                    {selectedAcp.website ? (
                      <a
                        aria-label={gt`Open documentation for ${{ name: selectedAcp.name }} (${{ id: selectedAcp.id }})`}
                        className="text-muted-foreground hover:text-foreground"
                        href={selectedAcp.website}
                        rel="noreferrer"
                        target="_blank"
                      >
                        <T>Docs</T>
                      </a>
                    ) : null}
                    {selectedAcp.repository ? (
                      <a
                        aria-label={gt`Open source for ${{ name: selectedAcp.name }} (${{ id: selectedAcp.id }})`}
                        className="text-muted-foreground hover:text-foreground"
                        href={selectedAcp.repository}
                        rel="noreferrer"
                        target="_blank"
                      >
                        {gt({ context: "link to source code" })`Source`}
                      </a>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <SettingsGroup
                variant="plain"
                className={cn(wizardStep !== identityStep && "hidden")}
              >
                <SettingsRow
                  title={
                    <label htmlFor="add-provider-label">
                      {gt({ context: "noun, display name" })`Label`}
                    </label>
                  }
                  description={
                    <span id="add-provider-label-description">
                      <T>Shown in the provider list.</T>
                    </span>
                  }
                  control={
                    <Input
                      id="add-provider-label"
                      aria-describedby="add-provider-label-description"
                      size="sm"
                      className="w-full @min-[32rem]/settings-row:w-56"
                      placeholder={gt`e.g. Work`}
                      value={label}
                      onChange={(event) => setIdentityDraft({ label: event.target.value })}
                      onKeyDown={handleIdentityKeyDown}
                    />
                  }
                />
                <SettingsRow
                  title={
                    <label htmlFor="add-provider-instance-id">
                      <T>Instance ID</T>
                    </label>
                  }
                  description={
                    <span id="add-provider-instance-id-description">
                      <T>Letters, digits, '-', or '_'.</T>
                    </span>
                  }
                  status={
                    showInstanceIdError ? (
                      <span
                        id="add-provider-instance-id-error"
                        role="alert"
                        className="text-destructive"
                      >
                        {instanceIdError}
                      </span>
                    ) : undefined
                  }
                  control={
                    <Input
                      id="add-provider-instance-id"
                      aria-describedby={
                        showInstanceIdError
                          ? "add-provider-instance-id-description add-provider-instance-id-error"
                          : "add-provider-instance-id-description"
                      }
                      size="sm"
                      className="w-full @min-[32rem]/settings-row:w-56"
                      placeholder={`${driver}_work`}
                      value={instanceId}
                      onChange={(event) => {
                        setIdentityDraft({ instanceIdOverride: event.target.value });
                      }}
                      onKeyDown={handleIdentityKeyDown}
                      aria-invalid={showInstanceIdError}
                    />
                  }
                />
                <SettingsRow
                  title={gt`Accent color`}
                  description={gt`Optional marker shown in the picker.`}
                  control={
                    <ProviderAccentColorPicker
                      displayName={label || driverOption.label}
                      value={accentColor || undefined}
                      onCommit={(value) => setIdentityDraft({ accentColor: value })}
                      layout="inline"
                    />
                  }
                />
              </SettingsGroup>

              {!isAcpRegistry && driverSettingsFields.length > 0 ? (
                <SettingsGroup variant="plain" className={cn(wizardStep !== 2 && "hidden")}>
                  {isN9Harness ? (
                    <div className="grid gap-2 rounded-lg border border-border/70 p-3">
                      <div>
                        <p className="text-xs font-medium text-foreground">
                          <T>Relay presets</T>
                        </p>
                        <p className="mt-0.5 text-2xs text-muted-foreground">
                          <T>
                            Choose a relay station to fill its protocol and endpoint, then fetch its
                            models.
                          </T>
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {RELAY_STATION_PRESETS.map((preset) => (
                          <Button
                            key={preset.id}
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => handleApplyRelayPreset(preset)}
                          >
                            {preset.displayName}
                          </Button>
                        ))}
                      </div>
                      {n9PresetPlaceholder === null ? null : (
                        <p className="text-2xs text-muted-foreground">
                          {gt`Endpoint example: ${{ url: n9PresetPlaceholder }}`}
                        </p>
                      )}
                    </div>
                  ) : null}
                  <ProviderSettingsForm
                    definition={driverOption}
                    value={configDraft}
                    idPrefix={`add-provider-${driver}`}
                    variant="settings"
                    onChange={setConfigDraft}
                    managed={
                      driverLocks && { keys: driverLocks.configKeys, reason: driverLocks.reason }
                    }
                    environmentId={environmentId}
                  />
                  {isN9Harness ? (
                    <div className="rounded-lg border border-border/70 p-3">
                      <RelayModelDiscoverySection
                        key={`relay-${driver}-${relayDiscoveryEpochByDriver[driver] ?? 0}`}
                        environmentId={environmentId}
                        protocol={n9DiscoveryProtocol}
                        baseUrl={n9BaseUrl}
                        apiKey={n9ApiKeyDraft}
                        usesSecretReference={n9UsesSecretReference}
                        selectedModels={selectedModels}
                        onChangeSelectedModels={updateSelectedModels}
                        onDiscoveredModelsChange={updateDiscoveredModels}
                        onDraftInputChange={updateRelayDraft}
                        onNormalizedBaseUrl={handleN9NormalizedBaseUrl}
                      />
                    </div>
                  ) : null}
                  {isCliRelayDriver && cliDiscoveryProtocol !== null ? (
                    <CliRelayEndpointSection
                      key={`cli-relay-${driver}`}
                      environmentId={environmentId}
                      protocol={cliDiscoveryProtocol}
                      baseUrl={cliRelayDraft.baseUrl}
                      apiKey={cliRelayDraft.apiKey}
                      selectedModels={selectedModels}
                      onChangeBaseUrl={(value) => updateCliRelayDraft({ baseUrl: value })}
                      onChangeApiKey={(value) => updateCliRelayDraft({ apiKey: value })}
                      onChangeSelectedModels={updateSelectedModels}
                      onDiscoveredModelsChange={updateDiscoveredModels}
                      onDraftInputChange={updateRelayDraft}
                      onChangeNormalizedBaseUrl={handleCliNormalizedBaseUrl}
                    />
                  ) : null}
                </SettingsGroup>
              ) : !isAcpRegistry && wizardStep === 2 ? (
                <div className="grid gap-2">
                  <p className="text-sm text-muted-foreground">
                    <T>This driver has no required configuration. You can add the instance now.</T>
                  </p>
                </div>
              ) : null}
            </WizardPanel>

            <WizardFooter>
              <Button
                variant={wizardStep === 0 ? "ghost-muted" : "outline"}
                size="sm"
                disabled={isSaving || isPreparingRegistryAgent}
                onClick={() => {
                  if (wizardStep === 0) {
                    onOpenChange(false);
                    return;
                  }
                  setWizardStep((step) => Math.max(0, step - 1));
                }}
              >
                {wizardStep === 0 ? gt`Cancel` : gt`Back`}
              </Button>
              {wizardStep === 0 && !hasNoAvailableDrivers && driver === "codex" ? (
                <>
                  <Button variant="outline" size="sm" onClick={() => navigateToStep(1)}>
                    <T>Configure manually</T>
                  </Button>
                  <Button
                    size="sm"
                    disabled={
                      isSaving ||
                      !canManageProviders ||
                      hasNoAvailableDrivers ||
                      instanceIdError !== null ||
                      cliRelayBaseUrlIssue !== null
                    }
                    onClick={() => void handleSave({ signIn: true })}
                  >
                    {isSaving ? gt`Adding...` : gt`Sign in to Codex`}
                  </Button>
                </>
              ) : wizardStep < (isAcpRegistry ? 1 : 2) ? (
                <Button
                  size="sm"
                  disabled={
                    isPreparingRegistryAgent ||
                    hasNoAvailableDrivers ||
                    cliRelayBaseUrlIssue !== null
                  }
                  onClick={() => navigateToStep(wizardStep + 1)}
                >
                  <T>Next</T>
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={
                    isSaving ||
                    !canManageProviders ||
                    hasNoAvailableDrivers ||
                    cliRelayBaseUrlIssue !== null
                  }
                  onClick={() => void handleSave()}
                >
                  {isSaving
                    ? gt`Adding...`
                    : isAcpRegistry && !isLocalAcp
                      ? gt`Continue to sign-in`
                      : gt`Add instance`}
                </Button>
              )}
            </WizardFooter>
          </>
        )}
      </WizardPopup>
    </Dialog>
  );
}
