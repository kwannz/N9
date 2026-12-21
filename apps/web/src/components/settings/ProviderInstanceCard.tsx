// 职责：提供方实例卡片：状态/身份/运行配置/环境变量/模型同步与第三方 API 快速保存。
// 边界：只经 onUpdate/onUpdateEnvironment 写回实例；托管环境变量名与预设模型逻辑复用纯逻辑模块。
// 不变量：Environment 区隐藏托管中转变量且编辑自定义变量时原样保留；中转卡片唯一的保存按钮原子写入环境与 customModels；
// 模型列表以服务端顺序为准，不得把服务端置顶的自定义模型挪到内置模型之后。
import { Spinner } from "~/components/ui/spinner";

import {
  AlertTriangleIcon,
  CheckIcon,
  ArrowUpCircleIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LayersIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
  LockIcon,
  LockOpenIcon,
} from "lucide-react";
import { Fragment, useId, useState, type ReactElement, type ReactNode } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import {
  AuthProvidersManageScope,
  isGatewayInstanceId,
  isProviderDriverKind,
  isSecretReference,
  resolveProviderInstanceEnabled,
  type DiscoveredRelayModel,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type AcpRegistryUrlAuthAction,
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderRelayDiscoveryProtocol,
  type SecretReference,
  type ServerProvider,
  type ServerProviderModel,
} from "@n9tools/contracts";

import { cn } from "../../lib/utils";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SecretInput } from "./SecretInput";
import {
  CliRelayBaseUrlErrorMessage,
  RelayModelDiscoverySection,
} from "./RelayModelDiscoverySection";
import {
  CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES,
  applyCliRelayEnvironment,
  cliRelayBaseUrlError,
  mergeCustomRelayModels,
  mergeRelayCustomModels,
  parseManualRelayModelInput,
  providerDriverDiscoveryProtocol,
  readCliRelayEnvironment,
  relayPresetModelMetadata,
  relayPresetSelectedModels,
  codexRelayPresets,
  relayPresetsForRuntime,
  type RelayStationPreset,
} from "./providerRelay.logic";
import { applyRelayPresetBaseUrl } from "./AddProviderInstanceDialog.logic";
import { SecretSourceInput, type SecretSource } from "./SecretSourceInput";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { ManagedControl, ManagedNotice } from "../ManagedPolicy";
import { managedInstanceLocks, useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentScope } from "../../state/session";
import { disallowedProviderMessage, isManagedDriverAllowed } from "@n9tools/contracts";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type {
  ProviderClientDefinition,
  ProviderEnvironmentField,
} from "@n9tools/provider-core/client";
import {
  deriveProviderSettingsFields,
  ProviderSettingsForm,
  reconcileRowsDraft,
  seedRowsDraft,
} from "./ProviderSettingsForm";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { UsageAccessReads } from "../usage/UsageAccessReads";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { AcpSessionManagementSection } from "./AcpSessionManagementSection";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import {
  type CustomModelSave,
  customModelsKey,
  pendingCustomModelSaves,
  settleCustomModelSave,
} from "./customModelSaves.logic";
import {
  readCustomModelsWithWindow,
  toCustomModelSettingWithWindow,
  type CustomModelWithWindow,
} from "./customModelEditor.logic";
import { getProviderRestartNotice } from "../ProviderUpdateLaunchNotification.logic";
import { N9HarnessConformanceSection } from "./N9HarnessConformanceSection";
import { showsN9HarnessConformance } from "./N9HarnessConformanceSection.logic";
import {
  getProviderReinstallCommand,
  getProviderVersionAdvisoryPresentation,
  PROVIDER_STATUS_STYLES,
  getProviderStatusKey,
  getProviderSummary,
  getProviderVersionLabel,
  providerAuthLabel,
} from "./providerStatus";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function ProviderStatusDiagnostic({
  detail,
  children,
}: {
  detail: string | null;
  children: ReactElement;
}) {
  if (!detail) return children;
  return <SharedTooltipTrigger render={children} label={detail} />;
}

let environmentVariableDraftId = 0;
const DRAFT_ROW_ID_PREFIX = "provider-env-";
const nextEnvironmentVariableDraftId = () =>
  `${DRAFT_ROW_ID_PREFIX}${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: ProviderInstanceEnvironmentVariable["value"];
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

let savedEnvironmentVariableRowId = 0;

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
  id: string,
): EnvironmentDraftRow {
  return {
    id,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
  };
}

// A blank row is skipped; any other row with a bad name, or a saved secret with no name, holds back every edit.
function environmentRowBlocksPublish(row: EnvironmentDraftRow): boolean {
  const name = row.name.trim();
  if (ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) return false;
  return (
    name.length > 0 || row.value !== "" || row.sensitive !== true || row.valueRedacted === true
  );
}

// A reseed gives each variable the id of the next unclaimed row with its current name, so another
// tab's edit neither remounts a row mid-typing nor hands its typed value to another variable.
function toEnvironmentDraftRows(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  previousRows: ReadonlyArray<EnvironmentDraftRow> = [],
) {
  const unclaimed = [...previousRows];
  return environment.map((variable) => {
    const match = unclaimed.findIndex((row) => row.name === variable.name);
    const [previous] = match < 0 ? [] : unclaimed.splice(match, 1);
    return makeEnvironmentDraftRow(
      variable,
      previous?.id ?? `saved-env-${savedEnvironmentVariableRowId++}`,
    );
  });
}

function environmentValuesEqual(
  left: ProviderInstanceEnvironmentVariable["value"],
  right: ProviderInstanceEnvironmentVariable["value"],
): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left.provider === right.provider && left.reference === right.reference;
}

function providerEnvironmentsEqual(
  left: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  right: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): boolean {
  return (
    left.length === right.length &&
    left.every((variable, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        variable.name === other.name &&
        environmentValuesEqual(variable.value, other.value) &&
        variable.sensitive === other.sensitive &&
        variable.valueRedacted === other.valueRedacted
      );
    })
  );
}

function readConfigString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Preserve explicit empty arrays/objects; clearing a custom list differs from selecting driver defaults. */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

export function buildProviderRelaySyncInstanceUpdate(
  instance: ProviderInstanceConfig,
  patch: {
    readonly customModels?: ReadonlyArray<CustomModelWithWindow>;
    readonly environment?: ReadonlyArray<ProviderInstanceEnvironmentVariable> | null;
  },
): ProviderInstanceConfig {
  const { config: existingConfig, environment: existingEnvironment, ...rest } = instance;
  const nextConfig =
    patch.customModels === undefined
      ? existingConfig
      : nextConfigBlobWithValue(
          existingConfig,
          "customModels",
          patch.customModels.map(toCustomModelSettingWithWindow),
        );
  let nextEnvironment = existingEnvironment;
  if (patch.environment !== undefined && patch.environment !== null) {
    const cleaned = patch.environment.filter((variable) => variable.name.trim().length > 0);
    nextEnvironment = cleaned.length > 0 ? cleaned : undefined;
  }
  return {
    ...rest,
    ...(nextConfig === undefined ? {} : { config: nextConfig }),
    ...(nextEnvironment === undefined ? {} : { environment: nextEnvironment }),
  } as ProviderInstanceConfig;
}

/** 服务端顺序为准：服务端置顶的自定义模型（含 isDefault）原位保留并合并本地名称/能力/窗口；
 * 尚未进入快照的本地自定义模型补在前导自定义模型之后，否则追加到末尾。 */
export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<CustomModelWithWindow>;
}): ReadonlyArray<ServerProviderModel & { readonly contextWindow?: number }> {
  const liveModels = input.liveModels ?? [];
  const customBySlug = new Map(input.customModels.map((entry) => [entry.slug, entry] as const));
  const customByLowerSlug = new Map(
    input.customModels.map((entry) => [entry.slug.toLowerCase(), entry] as const),
  );
  const shownSlugs = new Set<string>();
  const merged = liveModels.map((model) => {
    const entry = customBySlug.get(model.slug) ?? customByLowerSlug.get(model.slug.toLowerCase());
    if (entry === undefined) return model;
    shownSlugs.add(entry.slug);
    if (!model.isCustom) return model;
    return {
      ...model,
      name: entry.name,
      capabilities: entry.capabilities ?? model.capabilities,
      ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
    };
  });
  const pending = input.customModels.flatMap((entry) =>
    shownSlugs.has(entry.slug)
      ? []
      : [
          {
            slug: entry.slug,
            name: entry.name,
            isCustom: true,
            capabilities: entry.capabilities,
            ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
          },
        ],
  );
  if (liveModels[0]?.isCustom !== true) return [...merged, ...pending];
  const firstBuiltIn = liveModels.findIndex((model) => !model.isCustom);
  const insertAt = firstBuiltIn < 0 ? merged.length : firstBuiltIn;
  return [...merged.slice(0, insertAt), ...pending, ...merged.slice(insertAt)];
}

function ProviderAuthEmail(props: { readonly email: string | undefined }) {
  const gt = useGT();
  const email = props.email?.trim();
  if (!email) return null;

  return (
    <RedactedSensitiveText
      value={email}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
}

type ProviderVersionAdvisory = NonNullable<
  ReturnType<typeof getProviderVersionAdvisoryPresentation>
>;

// The popover and the Status row both offer the same update action, so the
// label, busy state and progress line live in one place.
function ProviderVersionUpdateAction(props: {
  readonly advisory: ProviderVersionAdvisory;
  readonly isReinstall: boolean;
  readonly isUpdating: boolean;
  readonly progress: string | null;
  readonly problem: string | null;
  readonly stretch: boolean;
  readonly onRun: () => void;
}) {
  const { advisory, isReinstall, isUpdating, progress, problem, stretch, onRun } = props;
  const gt = useGT();
  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="outline"
        className={cn(stretch ? "w-full" : "w-fit")}
        disabled={isUpdating}
        onClick={onRun}
      >
        {isUpdating ? <Spinner /> : <DownloadIcon />}
        {isUpdating
          ? gt`Updating`
          : advisory.targetVersion
            ? gt`Install ${{ version: getProviderVersionLabel(advisory.targetVersion) }}`
            : isReinstall
              ? gt`Reinstall`
              : gt`Update now`}
      </Button>
      {progress || problem ? (
        <p
          aria-live="polite"
          className={cn(
            "text-xs leading-snug [overflow-wrap:anywhere]",
            problem ? "text-warning" : "text-muted-foreground",
          )}
        >
          {progress ?? problem}
        </p>
      ) : null}
    </>
  );
}

function readProviderEnvironmentVariable(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  name: string,
): ProviderInstanceEnvironmentVariable | undefined {
  return environment?.find((variable) => variable.name === name);
}

function providerEnvironmentWithoutNames(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  names: ReadonlySet<string>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  return (environment ?? []).filter((variable) => !names.has(variable.name));
}

export function nextProviderEnvironmentWithFieldValue(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  field: ProviderEnvironmentField,
  value: string,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const trimmed = value.trim();
  const next: ProviderInstanceEnvironmentVariable[] = [];
  let found = false;

  for (const variable of environment ?? []) {
    if (variable.name !== field.name) {
      next.push(variable);
      continue;
    }
    found = true;
    if (trimmed.length > 0) {
      next.push({
        name: variable.name,
        value: trimmed,
        sensitive: field.sensitive ?? true,
      });
    }
  }

  if (!found && trimmed.length > 0) {
    next.push({
      name: field.name,
      value: trimmed,
      sensitive: field.sensitive ?? true,
    });
  }

  return next;
}

export function nextProviderEnvironmentWithFieldSecret(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  field: ProviderEnvironmentField,
  secret: SecretReference | undefined,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const others = providerEnvironmentWithoutNames(environment, new Set([field.name]));
  return secret === undefined
    ? others
    : [...others, { name: field.name, value: secret, sensitive: true }];
}

function ProviderEnvironmentFieldRow(props: {
  readonly field: ProviderEnvironmentField;
  readonly variable: ProviderInstanceEnvironmentVariable | undefined;
  readonly idPrefix: string;
  readonly onCommit: (field: ProviderEnvironmentField, value: string) => void;
  readonly onSecretChange: (
    field: ProviderEnvironmentField,
    secret: SecretReference | undefined,
  ) => void;
  readonly onRemove: (field: ProviderEnvironmentField) => void;
  readonly managedReason?: string | undefined;
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const inputId = `${props.idPrefix}-environment-${props.field.name}`;
  const value = props.variable?.valueRedacted ? "" : (props.variable?.value ?? "");

  return (
    <SettingsRow
      title={<label htmlFor={inputId}>{props.field.label}</label>}
      description={props.field.description}
      managed={props.managedReason}
      control={
        <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
          {props.field.sensitive === false ? (
            <DraftInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              autoComplete="off"
              value={typeof value === "string" ? value : ""}
              onCommit={(next) => props.onCommit(props.field, next)}
              placeholder={props.field.placeholder}
              spellCheck={false}
            />
          ) : (
            <SecretSourceInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              value={value}
              onCommit={(next) => props.onCommit(props.field, next)}
              placeholder={props.field.placeholder}
              configured={props.variable?.valueRedacted === true}
              spellCheck={false}
              aria-label={props.field.label}
              sources={props.secretSources}
              environmentId={props.environmentId}
              onSecretChange={(secret) => props.onSecretChange(props.field, secret)}
            />
          )}
          {props.variable ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-destructive"
              onClick={() => props.onRemove(props.field)}
              aria-label={gt`Clear ${{ field: props.field.label }}`}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

export function ProviderEnvironmentSection(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
  /** Variables an administrator's policy pins: listed by name, never editable or removable. */
  readonly managed?: { readonly names: ReadonlySet<string>; readonly reason: string } | undefined;
  readonly secretSources?: ReadonlyArray<SecretSource>;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const [storedDraft, setDraft] = useState(() =>
    seedRowsDraft(props.environment, toEnvironmentDraftRows),
  );
  let draft = reconcileRowsDraft(
    storedDraft,
    props.environment,
    providerEnvironmentsEqual,
    (environment) => toEnvironmentDraftRows(environment, storedDraft.rows),
  );
  if (draft.rows !== storedDraft.rows) {
    // Keep rows the server never acknowledged, even across an external reseed.
    const acknowledged = new Set(storedDraft.seen.map((variable) => variable.name));
    const unpublished = storedDraft.rows.filter(
      (row) =>
        row.id.startsWith(DRAFT_ROW_ID_PREFIX) &&
        !acknowledged.has(row.name) &&
        !draft.rows.some((incoming) => incoming.name === row.name),
    );
    if (unpublished.length > 0) draft = { ...draft, rows: [...draft.rows, ...unpublished] };
  }
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;
  const setRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) =>
    setDraft({ ...draft, rows: nextRows });

  const publishRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const published: ProviderInstanceEnvironmentVariable[] = [];
    for (const row of nextRows) {
      if (environmentRowBlocksPublish(row)) return;
      const name = row.name.trim();
      if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) continue;
      const { id: _id, ...rest } = row;
      published.push({ ...rest, name });
    }
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: published });
    props.onChange(published);
  };

  const updateVariable = (id: string, patch: Partial<Omit<EnvironmentDraftRow, "id">>) => {
    // A row named like a pinned variable renders as the policy's, with no way to edit or remove it.
    if (patch.name !== undefined && props.managed?.names.has(patch.name)) return;
    const nextRows = rows.map((row) =>
      row.id === id
        ? {
            ...row,
            ...patch,
            ...(patch.value !== undefined ? { valueRedacted: false } : {}),
          }
        : row,
    );
    setRows(nextRows);
    publishRows(nextRows);
  };

  const setVariableSecret = (id: string, secret: SecretReference | undefined) => {
    const nextRows = rows.map((row) => {
      if (row.id !== id) return row;
      const { valueRedacted: _valueRedacted, ...rest } = row;
      return { ...rest, value: secret ?? "" };
    });
    setRows(nextRows);
    publishRows(nextRows);
  };

  const removeVariable = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    setRows(nextRows);
    publishRows(nextRows);
  };

  const addVariable = () =>
    setRows([
      ...rows,
      {
        id: nextEnvironmentVariableDraftId(),
        name: "",
        value: "",
        sensitive: true,
      },
    ]);

  return (
    <SettingsRow
      title={gt`Variables`}
      description={gt`API keys, base URLs, and other per-instance CLI settings.`}
      control={
        <Button type="button" size="sm" variant="outline" onClick={addVariable}>
          <PlusIcon className="size-3" />
          <T>Add variable</T>
        </Button>
      }
    >
      {rows.length > 0 ? (
        <div className="mt-3 min-w-0 space-y-2 pb-2">
          {rows.map((variable, index) => {
            if (props.managed?.names.has(variable.name)) {
              return (
                <div key={variable.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <code className="min-w-0 truncate text-xs sm:w-44 sm:shrink-0">
                    {variable.name}
                  </code>
                  <span className="text-xs text-muted-foreground">{props.managed.reason}</span>
                </div>
              );
            }
            const nameInput = (
              <DraftInput
                size="sm"
                font="mono"
                className="min-w-0 flex-1"
                value={variable.name}
                onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                disabled={variable.valueRedacted === true}
                placeholder={gt({
                  context: "placeholder for an environment variable name",
                })`VARIABLE_NAME`}
                spellCheck={false}
                aria-label={gt`Environment variable name ${{ number: index + 1 }}`}
                aria-invalid={
                  (variable.valueRedacted !== true && environmentRowBlocksPublish(variable)) ||
                  undefined
                }
              />
            );
            const removeButton = (
              <Button
                type="button"
                size="icon-micro"
                variant="ghost-destructive"
                onClick={() => removeVariable(variable.id)}
                aria-label={gt`Remove environment variable ${{ name: variable.name || index + 1 }}`}
              >
                <XIcon className="size-3" />
              </Button>
            );
            const sensitiveToggle =
              typeof variable.value === "string" ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-micro"
                      variant="ghost-muted"
                      disabled={variable.valueRedacted === true}
                      onClick={() => {
                        const sensitive = !variable.sensitive;
                        updateVariable(variable.id, {
                          sensitive,
                          ...(sensitive && variable.valueRedacted === undefined
                            ? {}
                            : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                        });
                      }}
                      aria-pressed={variable.sensitive}
                      aria-label={gt`Mark environment variable ${{ name: variable.name || index + 1 }} as sensitive`}
                    >
                      {variable.sensitive ? (
                        <LockIcon className="size-3" />
                      ) : (
                        <LockOpenIcon className="size-3" />
                      )}
                    </Button>
                  }
                  label={variable.sensitive ? gt`Sensitive, stored separately` : gt`Plain text`}
                />
              ) : null;
            const layout = (source: ReactNode, value: ReactNode) => (
              <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border p-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {nameInput}
                  {source}
                  {removeButton}
                </div>
                <div className="flex min-w-0 items-start gap-1.5">
                  {value}
                  {sensitiveToggle}
                </div>
              </div>
            );
            return (
              <Fragment key={variable.id}>
                {variable.sensitive ? (
                  <SecretSourceInput
                    size="sm"
                    font="mono"
                    className="min-w-0 flex-1"
                    value={variable.valueRedacted ? "" : variable.value}
                    onCommit={(value) => updateVariable(variable.id, { value })}
                    placeholder={gt({
                      context: "placeholder for an environment variable value",
                    })`value`}
                    configured={variable.valueRedacted === true}
                    spellCheck={false}
                    aria-label={gt`Environment variable value ${{ number: index + 1 }}`}
                    sources={props.secretSources ?? []}
                    environmentId={props.environmentId}
                    onSecretChange={(secret) => setVariableSecret(variable.id, secret)}
                  >
                    {(parts) => layout(parts.source, parts.value)}
                  </SecretSourceInput>
                ) : (
                  layout(
                    null,
                    <DraftInput
                      size="sm"
                      font="mono"
                      className="min-w-0 flex-1"
                      value={
                        variable.valueRedacted || typeof variable.value !== "string"
                          ? ""
                          : variable.value
                      }
                      onCommit={(value) => updateVariable(variable.id, { value })}
                      autoComplete="off"
                      placeholder={gt({
                        context: "placeholder for an environment variable value",
                      })`value`}
                      spellCheck={false}
                      aria-label={gt`Environment variable value ${{ number: index + 1 }}`}
                    />,
                  )
                )}
              </Fragment>
            );
          })}
          <p className="text-xs text-muted-foreground">
            {rows.some((row) => row.valueRedacted === true)
              ? gt`Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.`
              : gt`Sensitive values are stored separately and never returned to the app.`}
          </p>
        </div>
      ) : null}
    </SettingsRow>
  );
}

function ProjectOverrideInheritance({
  projectEnabled,
  deviceEnabled,
}: {
  readonly projectEnabled: boolean;
  readonly deviceEnabled: boolean;
}) {
  const gt = useGT();
  const layers = [
    {
      key: "project",
      label: gt({ context: "settings layer" })`Project`,
      enabled: projectEnabled,
      effective: true,
    },
    {
      key: "device",
      label: gt({ context: "settings layer" })`Device`,
      enabled: deviceEnabled,
      effective: false,
    },
  ];
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`Overridden for this project. Show where this value comes from`}
              />
            }
          />
        }
        label={
          <>
            <T>Overridden for this project</T>
          </>
        }
      >
        <LayersIcon className="size-3 text-primary" />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="md" padding="none">
        <ol role="list" className="px-3 py-2.5 text-sm">
          {layers.map((layer) => (
            <li
              key={layer.key}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                layer.effective && "bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.label}
              </span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  layer.effective ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.enabled
                  ? gt({ context: "setting state" })`On`
                  : gt({ context: "setting state" })`Off`}
                {layer.effective ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                ) : (
                  <span aria-hidden className="size-3.5 shrink-0" />
                )}
              </span>
            </li>
          ))}
        </ol>
      </PopoverPopup>
    </Popover>
  );
}

interface ProjectOverrideControl {
  readonly value: boolean | undefined;
  readonly effectiveEnabled: boolean;
  readonly onChange: (next: boolean) => void;
  readonly onReset: () => void;
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: ProviderClientDefinition | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly mode: "list" | "editor";
  readonly selected?: boolean | undefined;
  readonly onSelect?: (() => void) | undefined;
  readonly readOnly?: boolean | undefined;
  readonly canWriteSettings?: boolean;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => Promise<boolean>;
  readonly onDelete?: (() => void) | undefined;
  readonly headerAction?: ReactNode | undefined;
  readonly setup?: ReactNode;
  readonly runtime?: ReactNode;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  readonly onRunUpdate?: (() => void) | undefined;
  readonly onInstallRecommended?: (() => void) | undefined;
  readonly isUpdating?: boolean | undefined;
  readonly onAcceptUrlAuth?: ((action: AcpRegistryUrlAuthAction) => void) | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly secretSources?: ReadonlyArray<SecretSource>;
  readonly projectOverride?: ProjectOverrideControl | undefined;
  readonly acpProjects?:
    | ReadonlyArray<{
        readonly id: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
      }>
    | undefined;
}

const EMPTY_ACP_PROJECTS: NonNullable<ProviderInstanceCardProps["acpProjects"]> = [];
const NO_SECRET_SOURCES: ReadonlyArray<SecretSource> = [];
const NO_CUSTOM_MODELS: ReadonlyArray<CustomModelWithWindow> = [];

/**
 * Every custom model save writes the whole list, so the next edit starts from the last list sent
 * until the config stream echoes it, which can land before or after the save's reply.
 */
function useCustomModelSaves(
  stored: ReadonlyArray<CustomModelWithWindow>,
  save: (
    next: ReadonlyArray<CustomModelWithWindow>,
    environment?: ReadonlyArray<ProviderInstanceEnvironmentVariable> | null,
  ) => Promise<boolean>,
) {
  const [saves, setSaves] = useState<ReadonlyArray<CustomModelSave>>([]);
  const storedKey = customModelsKey(stored);
  const [previousStoredKey, setPreviousStoredKey] = useState(storedKey);
  if (previousStoredKey !== storedKey) {
    setPreviousStoredKey(storedKey);
    // Unchanged contents can match a queued restore, so only a stream change can be an echo.
    setSaves((list) => pendingCustomModelSaves(list, storedKey));
  }
  const current = saves.at(-1)?.models ?? stored;
  const saveRelaySync = useStableCallback(
    async (patch: {
      readonly customModels: ReadonlyArray<CustomModelWithWindow>;
      readonly environment?: ReadonlyArray<ProviderInstanceEnvironmentVariable> | null;
    }) => {
      const sent: CustomModelSave = {
        models: patch.customModels,
        key: customModelsKey(patch.customModels),
      };
      setSaves((list) => [...list, sent]);
      const saved = await save(patch.customModels, patch.environment);
      setSaves((list) => settleCustomModelSave(list, sent, saved));
      return saved;
    },
  );
  const update = useStableCallback((next: ReadonlyArray<CustomModelWithWindow>) =>
    saveRelaySync({ customModels: next }),
  );
  return [current, update, saveRelaySync] as const;
}

const CODEX_RELAY_ENVIRONMENT_NAMES = ["OPENAI_BASE_URL", "OPENAI_API_KEY"] as const;

const hostnameOf = (url: string): string | null =>
  url.length > 0 && URL.canParse(url) ? new URL(url).hostname || null : null;

function ProviderRelayModelSync(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly protocol: ProviderRelayDiscoveryProtocol;
  readonly baseUrl: string;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined;
  readonly customModels: ReadonlyArray<CustomModelWithWindow>;
  readonly onSyncRelay: (patch: {
    readonly customModels: ReadonlyArray<CustomModelWithWindow>;
    readonly environment?: ReadonlyArray<ProviderInstanceEnvironmentVariable> | null;
  }) => Promise<boolean>;
  readonly onUpdateConfigKey: (key: string, value: unknown) => Promise<boolean>;
  readonly onUpdateEnvironment: (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => Promise<boolean>;
  readonly disabled: boolean;
  readonly managedReason?: string | undefined;
  readonly usesSecretReference?: boolean | undefined;
  /** 实例当前实际请求的端点（如来自 ~/.claude/settings.json），未保存 Base URL 时用于拉取模型。 */
  readonly inheritedEndpoint?: string | undefined;
}) {
  const gt = useGT();
  const canManageProviders = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const apiKeyId = useId();
  const cliBaseUrlId = useId();
  const cliApiKeyId = useId();
  const isCliRelay = props.driverKind === "claudeAgent" || props.driverKind === "codex";
  const storedCliRelay = isCliRelay
    ? readCliRelayEnvironment(props.driverKind, props.environment)
    : { baseUrl: "", hasApiKey: false };

  const [open, setOpen] = useState(
    props.driverKind === "n9" || (isCliRelay && storedCliRelay.baseUrl.length > 0),
  );
  const [temporaryApiKey, setTemporaryApiKey] = useState("");
  const [cliBaseUrlDraft, setCliBaseUrlDraft] = useState(storedCliRelay.baseUrl);
  const [cliApiKeyDraft, setCliApiKeyDraft] = useState("");
  const [clearSavedCliKey, setClearSavedCliKey] = useState(false);
  const [seenCliBaseUrl, setSeenCliBaseUrl] = useState(storedCliRelay.baseUrl);
  const [seenCliHasApiKey, setSeenCliHasApiKey] = useState(storedCliRelay.hasApiKey);
  const storedSlugs = props.customModels.map((entry) => entry.slug);
  const storedSlugsKey = JSON.stringify(storedSlugs);
  const [modelDraft, setModelDraft] = useState({
    key: storedSlugsKey,
    slugs: storedSlugs,
  });
  const [discoveredModels, setDiscoveredModels] = useState<ReadonlyArray<DiscoveredRelayModel>>([]);
  const [manualDraft, setManualDraft] = useState("");
  const [applyingModels, setApplyingModels] = useState(false);

  if (isCliRelay && seenCliBaseUrl !== storedCliRelay.baseUrl) {
    setSeenCliBaseUrl(storedCliRelay.baseUrl);
    setCliBaseUrlDraft(storedCliRelay.baseUrl);
  }
  if (isCliRelay && seenCliHasApiKey !== storedCliRelay.hasApiKey) {
    setSeenCliHasApiKey(storedCliRelay.hasApiKey);
    setClearSavedCliKey(false);
  }
  if (modelDraft.key !== storedSlugsKey) {
    setModelDraft({ key: storedSlugsKey, slugs: storedSlugs });
  }
  const cliBaseUrlError = isCliRelay ? cliRelayBaseUrlError(cliBaseUrlDraft) : null;

  const draftSlugs = modelDraft.key === storedSlugsKey ? modelDraft.slugs : storedSlugs;
  const effectiveDraftSlugs = mergeCustomRelayModels(
    draftSlugs,
    parseManualRelayModelInput(manualDraft),
  );
  const editingDisabled = props.disabled || !canManageProviders;
  const managedNotice = !canManageProviders
    ? gt`You do not have permission to manage providers on this environment.`
    : props.managedReason;

  const handleSelectedModelsChange = (
    nextSlugs: ReadonlyArray<string>,
    discovered?: ReadonlyArray<DiscoveredRelayModel>,
  ) => {
    if (editingDisabled) return;
    setModelDraft({
      key: storedSlugsKey,
      slugs: mergeCustomRelayModels([], nextSlugs),
    });
    if (discovered !== undefined && discovered.length > 0) setDiscoveredModels(discovered);
  };

  const cliRelayPresets =
    props.driverKind === "claudeAgent"
      ? relayPresetsForRuntime("claudeAgent")
      : props.driverKind === "codex"
        ? codexRelayPresets()
        : [];

  const handleApplyCliPreset = (preset: RelayStationPreset) => {
    if (editingDisabled || !canManageProviders) return;
    if (props.driverKind === "codex") {
      setCliBaseUrlDraft(preset.codexBaseUrl ?? cliBaseUrlDraft);
      setModelDraft({ key: storedSlugsKey, slugs: [] });
      setDiscoveredModels([]);
      setManualDraft("");
      return;
    }
    setCliBaseUrlDraft(applyRelayPresetBaseUrl(cliBaseUrlDraft, preset, "claudeAgent"));
    const presetModels = relayPresetSelectedModels(preset, "claudeAgent");
    setModelDraft({
      key: storedSlugsKey,
      slugs: mergeCustomRelayModels([], presetModels),
    });
    setDiscoveredModels(relayPresetModelMetadata(presetModels));
    setManualDraft("");
  };

  const handleDiscoveredModelsChange = (models: ReadonlyArray<DiscoveredRelayModel>) => {
    setDiscoveredModels(models);
  };

  const handleDraftInputChange = (value: string) => {
    setManualDraft(value);
  };

  const handleApplySelectedModels = async () => {
    if (editingDisabled || applyingModels || cliBaseUrlError !== null || !canManageProviders) {
      return;
    }
    const effectiveSlugs = mergeCustomRelayModels(
      draftSlugs,
      parseManualRelayModelInput(manualDraft),
    );
    const nextModels = readCustomModelsWithWindow(
      mergeRelayCustomModels({
        existingCustomModels: props.customModels,
        selectedSlugs: effectiveSlugs,
        discoveredMetadataById: new Map(
          discoveredModels.map((model) => [model.id, model] as const),
        ),
      }),
    );
    const baseUrl = cliBaseUrlDraft.trim();
    const apiKey = cliApiKeyDraft.trim();
    const hasRelayInput =
      baseUrl.length > 0 ||
      apiKey.length > 0 ||
      storedCliRelay.baseUrl.length > 0 ||
      storedCliRelay.hasApiKey;
    const nextEnvironment =
      isCliRelay && hasRelayInput
        ? applyCliRelayEnvironment(props.driverKind, props.environment, {
            baseUrl,
            apiKey,
            keepExistingSecret: storedCliRelay.hasApiKey && !clearSavedCliKey,
            models: effectiveSlugs,
          })
        : null;
    setApplyingModels(true);
    const saved = await props.onSyncRelay({
      customModels: nextModels,
      environment: nextEnvironment,
    });
    setApplyingModels(false);
    if (saved) {
      setModelDraft({ key: storedSlugsKey, slugs: effectiveSlugs });
      setManualDraft("");
      if (nextEnvironment !== null) {
        setCliBaseUrlDraft(baseUrl);
        setCliApiKeyDraft("");
        setClearSavedCliKey(false);
      }
    }
  };

  const handleNormalizedBaseUrl = (url: string) => {
    if (editingDisabled || !canManageProviders) return;
    if (isCliRelay) {
      const nextEnvironment = applyCliRelayEnvironment(props.driverKind, props.environment, {
        baseUrl: url,
        apiKey: "",
        keepExistingSecret: true,
      });
      setCliBaseUrlDraft(url);
      void props.onUpdateEnvironment(nextEnvironment);
      return;
    }
    void props.onUpdateConfigKey("baseUrl", url);
  };

  const ownBaseUrl = (isCliRelay ? cliBaseUrlDraft : props.baseUrl).trim();
  const inheritedEndpoint = props.inheritedEndpoint?.trim() ?? "";
  // 仅在实例没有任何自有 Base URL 时借用继承端点拉取；归一化结果不写回，避免把继承配置静默固化为中转。
  const usesInheritedEndpoint =
    ownBaseUrl.length === 0 && (!isCliRelay || storedCliRelay.baseUrl.length === 0);
  const borrowedEndpoint = usesInheritedEndpoint ? inheritedEndpoint : "";
  const discoveryBaseUrl = borrowedEndpoint || ownBaseUrl;
  const endpointHostname = hostnameOf(props.baseUrl.trim() || inheritedEndpoint);
  const discoveryApiKey = isCliRelay
    ? cliApiKeyDraft.trim().length > 0
      ? cliApiKeyDraft
      : undefined
    : temporaryApiKey.trim().length > 0
      ? temporaryApiKey
      : undefined;

  return (
    <div className="mb-3 rounded-lg border border-border/70">
      {managedNotice === undefined ? null : (
        <div className="px-3 pt-2">
          <ManagedNotice>{managedNotice}</ManagedNotice>
        </div>
      )}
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
          <span className="flex min-w-0 items-center gap-2">
            <T>Third-party API & model sync</T>
            {endpointHostname === null ? null : (
              <code className="truncate rounded bg-muted px-1.5 py-0.5 text-2xs font-normal text-muted-foreground">
                {endpointHostname}
              </code>
            )}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", open && "rotate-180")}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="grid gap-3 border-t border-border/70 p-3">
            {isCliRelay ? (
              <>
                {cliRelayPresets.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {cliRelayPresets.map((preset) => (
                      <Button
                        key={preset.id}
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={editingDisabled}
                        onClick={() => handleApplyCliPreset(preset)}
                      >
                        {preset.displayName}
                      </Button>
                    ))}
                  </div>
                ) : null}
                <div className="grid gap-1">
                  <label htmlFor={cliBaseUrlId} className="text-xs font-medium text-foreground">
                    <T>Base URL</T>
                  </label>
                  <Input
                    id={cliBaseUrlId}
                    size="sm"
                    value={cliBaseUrlDraft}
                    disabled={editingDisabled}
                    onChange={(event) => setCliBaseUrlDraft(event.target.value)}
                    placeholder={
                      borrowedEndpoint ||
                      (props.protocol === "anthropic"
                        ? gt`https://api.deepseek.com/anthropic`
                        : gt`https://api.example.com/v1`)
                    }
                    spellCheck={false}
                    aria-invalid={cliBaseUrlError !== null || undefined}
                  />
                  {cliBaseUrlError === null ? null : (
                    <CliRelayBaseUrlErrorMessage error={cliBaseUrlError} />
                  )}
                </div>
                <div className="grid gap-1">
                  <label htmlFor={cliApiKeyId} className="text-xs font-medium text-foreground">
                    <T>API key</T>
                  </label>
                  <SecretInput
                    id={cliApiKeyId}
                    size="sm"
                    value={cliApiKeyDraft}
                    disabled={editingDisabled}
                    onChange={(event) => setCliApiKeyDraft(event.target.value)}
                    placeholder={
                      storedCliRelay.hasApiKey && !clearSavedCliKey
                        ? gt`Saved API key kept`
                        : gt`Optional`
                    }
                  />
                  {storedCliRelay.hasApiKey ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-2xs text-muted-foreground">
                        {clearSavedCliKey ? (
                          <T>The saved API key will be removed when you save.</T>
                        ) : (
                          <T>Leave the API key empty to keep the saved one.</T>
                        )}
                      </p>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-destructive"
                        disabled={editingDisabled}
                        onClick={() => setClearSavedCliKey((clear) => !clear)}
                      >
                        {clearSavedCliKey ? <T>Keep saved API key</T> : <T>Clear saved API key</T>}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {props.baseUrl.trim().length > 0 ? (
                    gt`Endpoint: ${{ url: props.baseUrl }}`
                  ) : (
                    <T>No endpoint URL is saved on this instance yet.</T>
                  )}
                </p>
                <div className="grid gap-1">
                  <label htmlFor={apiKeyId} className="text-xs font-medium text-foreground">
                    <T>Temporary API key</T>
                  </label>
                  <SecretInput
                    id={apiKeyId}
                    size="sm"
                    value={temporaryApiKey}
                    disabled={editingDisabled}
                    onChange={(event) => setTemporaryApiKey(event.target.value)}
                    placeholder={gt`Optional temporary API key`}
                  />
                  <p className="text-2xs text-muted-foreground">
                    <T>
                      Used only for this fetch and not saved. Leave empty to use the instance's
                      saved API key.
                    </T>
                  </p>
                </div>
              </>
            )}
            <RelayModelDiscoverySection
              environmentId={props.environmentId}
              protocol={props.protocol}
              baseUrl={discoveryBaseUrl}
              apiKey={discoveryApiKey}
              instanceId={props.instanceId}
              usesSecretReference={props.usesSecretReference}
              selectedModels={draftSlugs}
              onChangeSelectedModels={handleSelectedModelsChange}
              onDiscoveredModelsChange={handleDiscoveredModelsChange}
              onDraftInputChange={handleDraftInputChange}
              onNormalizedBaseUrl={borrowedEndpoint ? undefined : handleNormalizedBaseUrl}
              disabled={editingDisabled}
            />
            <div className="flex justify-end">
              <Button
                type="button"
                size="xs"
                disabled={editingDisabled || applyingModels || cliBaseUrlError !== null}
                onClick={() => void handleApplySelectedModels()}
              >
                {applyingModels ? <Spinner /> : null}
                {isCliRelay ? (
                  <T>Save</T>
                ) : (
                  <T>
                    Apply selected models (<Var>{effectiveDraftSlugs.length}</Var>)
                  </T>
                )}
              </Button>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

/** Unknown drivers stay read-only to preserve fork config. projectOverride switches affect only the
 * project, not instance.enabled. */
export function ProviderInstanceCard({
  instanceId,
  instance,
  driverOption,
  liveProvider,
  mode,
  selected = false,
  onSelect,
  readOnly = false,
  canWriteSettings = true,
  onUpdate,
  onDelete,
  headerAction,
  setup,
  runtime,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
  onRunUpdate,
  onInstallRecommended,
  isUpdating = false,
  onAcceptUrlAuth,
  environmentId,
  acpProjects = EMPTY_ACP_PROJECTS,
  secretSources = NO_SECRET_SOURCES,
  projectOverride,
}: ProviderInstanceCardProps) {
  const gt = useGT();
  const m = useMessages();
  const enabled = projectOverride?.effectiveEnabled ?? resolveProviderInstanceEnabled(instance);
  const effectiveProvider = liveProvider && { ...liveProvider, enabled };
  const compatibility = enabled ? liveProvider?.compatibilityAdvisory : undefined;
  const statusKey = enabled ? getProviderStatusKey(effectiveProvider) : "disabled";
  const statusStyle = PROVIDER_STATUS_STYLES[statusKey];
  const summary = enabled
    ? getProviderSummary(effectiveProvider, m)
    : { headline: gt({ context: "provider status" })`Disabled`, detail: null };
  const authEmail = liveProvider?.auth.email?.trim();
  const isAuthenticated = enabled && liveProvider?.auth.status === "authenticated";
  const authLabel =
    enabled && liveProvider?.auth.status === "authenticated"
      ? (providerAuthLabel(liveProvider.auth, m) ?? null)
      : null;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const updateAdvisory = getProviderVersionAdvisoryPresentation(
    liveProvider?.versionAdvisory,
    liveProvider?.compatibilityAdvisory,
    enabled,
    m,
  );
  const reinstallCommand =
    enabled && !updateAdvisory ? getProviderReinstallCommand(liveProvider) : null;
  const isReinstall = reinstallCommand !== null;
  const versionAdvisory =
    updateAdvisory ??
    (isReinstall
      ? {
          title: gt`Reinstall needed`,
          detail: gt`This installation is missing files it needs to start. Reinstall it to fix it.`,
          updateCommand: reinstallCommand,
          emphasis: "strong" as const,
          targetVersion: null,
        }
      : null);
  const updateCommand = versionAdvisory?.updateCommand ?? null;
  const updateState = liveProvider?.updateState;
  const updateProgress = isUpdating
    ? ((updateState?.status === "queued" || updateState?.status === "running"
        ? updateState.message
        : null) ?? gt`Starting update`)
    : null;
  const updateProblem =
    !isUpdating && (updateState?.status === "failed" || updateState?.status === "unchanged")
      ? updateState.message
      : null;
  const restartNotice =
    enabled && !isUpdating && liveProvider ? getProviderRestartNotice(liveProvider) : null;
  const hasCompatibilityWarning =
    compatibility !== undefined &&
    compatibility.status !== "supported" &&
    compatibility.status !== "unknown";
  const VersionAdvisoryIcon =
    hasCompatibilityWarning || isReinstall ? AlertTriangleIcon : ArrowUpCircleIcon;
  const onRunVersionAction = readOnly
    ? undefined
    : versionAdvisory?.targetVersion
      ? onInstallRecommended
      : onRunUpdate;
  const urlAuthAction = liveProvider?.auth.action;
  const displayName =
    instance.displayName?.trim() || driverOption?.label || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const managedPolicy = useManagedPolicy(environmentId);
  const instanceLocks = managedInstanceLocks(managedPolicy, instance.driver, m);
  const managedDriverReason = isManagedDriverAllowed(managedPolicy, instance.driver)
    ? undefined
    : disallowedProviderMessage(
        managedPolicy?.organization,
        driverOption?.label ?? String(instance.driver),
      );
  const { copyToClipboard } = useCopyToClipboard<{ providerName: string }>({
    onCopy: ({ providerName }) => {
      toastManager.add({
        type: "success",
        title: gt`${{ provider: providerName }} update command copied`,
        description: gt`Run it in a terminal when you are ready to update.`,
      });
    },
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy ${{ provider: providerName }} update command`,
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    },
  });

  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;
  const storedCustomModels =
    instance.config !== null && typeof instance.config === "object"
      ? (instance.config as Record<string, unknown>).customModels
      : undefined;
  const [pendingUpdates, setPendingUpdates] = useState(0);
  const [saveFailed, setSaveFailed] = useState(false);
  const commitUpdate = (next: ProviderInstanceConfig) => {
    setSaveFailed(false);
    setPendingUpdates((count) => count + 1);
    const settle = (saved: boolean) => {
      setPendingUpdates((count) => Math.max(0, count - 1));
      if (!saved) setSaveFailed(true);
      return saved;
    };
    return Promise.resolve()
      .then(() => onUpdate(next))
      .then(settle, () => settle(false));
  };
  const [customModels, updateCustomModels, saveCustomModelsRelaySync] = useCustomModelSaves(
    instance.driver === "antigravity"
      ? NO_CUSTOM_MODELS
      : readCustomModelsWithWindow(storedCustomModels),
    (next, environment) =>
      commitUpdate(
        buildProviderRelaySyncInstanceUpdate(instance, {
          customModels: next,
          ...(environment === undefined ? {} : { environment }),
        }),
      ),
  );
  const modelsForDisplay = deriveProviderModelsForDisplay({
    liveModels: liveProvider?.models,
    customModels,
  });
  const relayDiscoveryProtocol = providerDriverDiscoveryProtocol(
    driverKind,
    readConfigString(instance.config, "protocol") ?? undefined,
  );
  const relayDiscoveryBaseUrl =
    driverKind === "n9"
      ? (readConfigString(instance.config, "baseUrl") ?? "")
      : readCliRelayEnvironment(driverKind, instance.environment).baseUrl;
  const relayEnvironmentNames =
    driverKind === "claudeAgent"
      ? CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES
      : driverKind === "codex"
        ? CODEX_RELAY_ENVIRONMENT_NAMES
        : [];
  const relayEnvironmentLocked =
    instanceLocks?.wholeEnvironment === true ||
    relayEnvironmentNames.some((name) => instanceLocks?.environmentNames.has(name) === true);
  const relayLocked =
    instanceLocks?.configKeys.has("customModels") === true ||
    (driverKind === "n9" && instanceLocks?.configKeys.has("baseUrl") === true) ||
    relayEnvironmentLocked;
  const relayManagedReason = relayLocked ? instanceLocks?.reason : undefined;
  const updateDisplayName = (value: string) => {
    const trimmed = value.trim();
    const { displayName: _omit, ...rest } = instance;
    void commitUpdate(
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnabled = (value: boolean) => {
    if (projectOverride) {
      projectOverride.onChange(value);
      return;
    }
    void commitUpdate({ ...instance, enabled: value });
  };

  const readsUsage = Object.values(PROVIDER_PRESENTATION).some(
    (presentation) => presentation.driverKind === instance.driver,
  );
  const updateUsageAccess = (allowed: boolean) => {
    void commitUpdate({ ...instance, usageAccess: allowed ? "allowed" : "denied" });
  };

  const updateAccentColor = (value: string) => {
    const normalized = normalizeProviderAccentColor(value);
    const { accentColor: _omit, ...rest } = instance;
    void commitUpdate(
      normalized
        ? ({ ...rest, accentColor: normalized } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateConfig = (nextConfig: Record<string, unknown> | undefined) => {
    const { config: _omit, ...rest } = instance;
    return commitUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) =>
    commitUpdate(buildProviderRelaySyncInstanceUpdate(instance, { environment }));
  const environmentFields = driverOption?.environmentFields ?? [];
  const environmentFieldNames = new Set(environmentFields.map((field) => field.name));
  const genericEnvironmentNames = new Set<string>([
    ...environmentFieldNames,
    ...relayEnvironmentNames,
  ]);
  const genericEnvironment = providerEnvironmentWithoutNames(
    instance.environment,
    genericEnvironmentNames,
  );
  const updateGenericEnvironment = (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => {
    const dedicatedEnvironment = (instance.environment ?? []).filter((variable) =>
      genericEnvironmentNames.has(variable.name),
    );
    updateEnvironment([...dedicatedEnvironment, ...environment]);
  };
  const updateEnvironmentField = (field: ProviderEnvironmentField, value: string) => {
    updateEnvironment(nextProviderEnvironmentWithFieldValue(instance.environment, field, value));
  };
  const updateEnvironmentFieldSecret = (
    field: ProviderEnvironmentField,
    secret: SecretReference | undefined,
  ) => {
    updateEnvironment(nextProviderEnvironmentWithFieldSecret(instance.environment, field, secret));
  };
  const removeEnvironmentField = (field: ProviderEnvironmentField) => {
    updateEnvironment(providerEnvironmentWithoutNames(instance.environment, new Set([field.name])));
  };

  const titleIconNode = (
    <ProviderInstanceIcon
      driverKind={driverKind ?? instance.driver}
      displayName={displayName}
      accentColor={accentColor}
      useN9Brand={isGatewayInstanceId(instanceId)}
      acpRegistryAgentId={
        readConfigString(instance.config, "source") === "local"
          ? undefined
          : (readConfigString(instance.config, "agentId") ?? undefined)
      }
      acpRegistryIconUrl={
        readConfigString(instance.config, "source") === "local"
          ? undefined
          : (readConfigString(instance.config, "registryIconUrl") ?? undefined)
      }
      showBadge={Boolean(accentColor)}
      className="size-5"
      iconClassName="size-4 text-foreground/80"
      badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 px-0.5 text-5xs"
    />
  );

  const titleTailNode = headerAction ? (
    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">{headerAction}</span>
  ) : null;

  const versionCodeNode = versionLabel ? (
    <code className="text-xs text-muted-foreground">{versionLabel}</code>
  ) : null;

  const statusDotNode =
    statusKey === "warning" || statusKey === "error" ? (
      <span className={cn("size-1.5 shrink-0 rounded-full", statusStyle.dot)} aria-hidden />
    ) : null;
  const needsAttention = statusKey === "warning" || statusKey === "error";
  const statusDiagnostic = hasCompatibilityWarning && needsAttention ? summary.detail : null;
  const inlineStatusDetail = hasCompatibilityWarning
    ? compatibility?.status === "broken"
      ? gt`Incompatible`
      : compatibility?.status === "unsupported"
        ? gt`Unsupported`
        : gt`Limited support`
    : summary.detail;
  const editorStatusNode =
    isAuthenticated && authEmail ? (
      <>
        {needsAttention ? statusDotNode : null}
        <span className="min-w-0 max-w-full">
          <T>
            Authenticated as{" "}
            <Var>
              <ProviderAuthEmail email={authEmail} />
            </Var>
          </T>
        </span>
        {authLabel ? <span>· {authLabel}</span> : null}
        {inlineStatusDetail ? (
          <span className="min-w-0 [overflow-wrap:anywhere]">· {inlineStatusDetail}</span>
        ) : null}
      </>
    ) : (
      <>
        {statusDotNode}
        <span>{summary.headline}</span>
        {inlineStatusDetail ? (
          <span className="min-w-0 [overflow-wrap:anywhere]">· {inlineStatusDetail}</span>
        ) : null}
      </>
    );
  const versionAdvisoryNode = versionAdvisory ? (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size={mode === "list" ? "icon-micro" : "icon-xs"}
                variant="ghost-muted"
                className={mode === "list" ? "pointer-events-auto relative shrink-0" : undefined}
                aria-label={gt`${{ status: updateProgress ? gt`Updating` : versionAdvisory.title }}, view details`}
              >
                {updateProgress ? (
                  <Spinner tone="muted" {...(mode === "list" ? { size: "sm" as const } : {})} />
                ) : (
                  <VersionAdvisoryIcon
                    className={cn(
                      mode === "list" && "size-3.5",
                      (hasCompatibilityWarning || isReinstall) && "text-warning",
                    )}
                  />
                )}
              </Button>
            }
          />
        }
        label={updateProgress ? gt`Updating` : versionAdvisory.title}
      />
      <PopoverPopup side="bottom" align="end" width="md" aria-label={versionAdvisory.title}>
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-0.5">
            <p className="text-sm font-semibold leading-tight text-foreground">
              {versionAdvisory.title}
            </p>
            <p
              className={cn(
                "text-xs leading-snug [overflow-wrap:anywhere]",
                versionAdvisory.emphasis === "strong" ? "text-warning" : "text-muted-foreground",
              )}
            >
              {versionAdvisory.detail}
            </p>
          </div>
          {onRunVersionAction ? (
            <ProviderVersionUpdateAction
              advisory={versionAdvisory}
              isReinstall={isReinstall}
              isUpdating={isUpdating}
              progress={updateProgress}
              problem={updateProblem}
              stretch
              onRun={onRunVersionAction}
            />
          ) : null}
          {onRunVersionAction && updateCommand ? (
            <div className="flex items-center gap-2 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
              <span aria-hidden className="h-px flex-1 bg-border" />
              <T>or, update manually using</T>
              <span aria-hidden className="h-px flex-1 bg-border" />
            </div>
          ) : null}
          {updateCommand ? (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
              <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">
                {updateCommand}
              </code>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="shrink-0"
                    onClick={() => copyToClipboard(updateCommand, { providerName: displayName })}
                    aria-label={gt`Copy update command`}
                  >
                    <CopyIcon className="size-3" />
                  </Button>
                }
                label={
                  <>
                    <T>Copy command</T>
                  </>
                }
              />
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  ) : null;

  if (mode === "list") {
    return (
      <div
        data-slot="settings-row"
        className={cn(
          "group relative flex min-h-18 items-center gap-3 px-3 py-3 transition-colors sm:px-4",
          selected
            ? "bg-foreground/[0.06] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "hover:bg-muted/25",
        )}
      >
        <div
          className={cn(
            "pointer-events-none flex min-w-0 flex-1 items-start gap-3 rounded-md text-left transition-opacity",
            !enabled && !selected && "opacity-60 group-hover:opacity-100",
          )}
        >
          <button
            type="button"
            className="pointer-events-auto absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onSelect}
            aria-label={gt`Select ${{ provider: displayName }}`}
            aria-pressed={selected}
          />
          {titleIconNode}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
              {versionLabel ? (
                <code className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">
                  {versionLabel}
                </code>
              ) : null}
              {versionAdvisoryNode}
            </span>
            <span className="mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground/80">
              {statusDotNode && !updateProgress ? (
                <span className="flex h-[1.45em] shrink-0 items-center">{statusDotNode}</span>
              ) : null}
              <ProviderStatusDiagnostic detail={statusDiagnostic}>
                <span
                  tabIndex={statusDiagnostic ? 0 : undefined}
                  aria-live="polite"
                  className="pointer-events-auto line-clamp-2 [overflow-wrap:anywhere]"
                >
                  {updateProgress ? (
                    gt`Updating · ${{ progress: updateProgress }}`
                  ) : (
                    <>
                      {summary.headline}
                      {needsAttention && inlineStatusDetail ? ` · ${inlineStatusDetail}` : null}
                    </>
                  )}
                </span>
              </ProviderStatusDiagnostic>
            </span>
          </span>
        </div>
        <span className="pointer-events-none relative flex h-5 shrink-0 items-center gap-1 *:pointer-events-auto">
          {projectOverride?.value !== undefined ? (
            <span className="flex items-center">
              <ProjectOverrideInheritance
                projectEnabled={projectOverride.value}
                deviceEnabled={resolveProviderInstanceEnabled(instance)}
              />
              <SettingResetButton
                ariaLabel={gt`Reset ${{ provider: displayName }} enablement to default`}
                tooltip={gt`Reset to the device setting`}
                disabled={readOnly || !canWriteSettings}
                onClick={projectOverride.onReset}
              />
            </span>
          ) : null}
          {/* The policy refuses switching it on; switching it off stays the user's call. */}
          <ManagedControl reason={enabled ? undefined : managedDriverReason}>
            <Switch
              checked={enabled}
              disabled={
                instance.driver === "grok" ||
                readOnly ||
                (projectOverride !== undefined && !canWriteSettings)
              }
              onCheckedChange={(checked) => updateEnabled(Boolean(checked))}
              aria-label={gt`Enable ${{ provider: displayName }}`}
            />
          </ManagedControl>
        </span>
      </div>
    );
  }

  const editorHeaderAction = (
    <div className="flex shrink-0 items-center gap-1.5">
      {driverOption?.badgeLabel ? (
        <Badge variant="warning" size="sm" className="shrink-0">
          {driverOption.badgeLabel}
        </Badge>
      ) : null}
      {versionCodeNode}
      {versionAdvisoryNode}
      <span
        inert={readOnly}
        aria-disabled={readOnly || undefined}
        // Empty, it would still add a flex gap and pull the version off the column edge.
        className={cn("inline-flex items-center gap-1 empty:hidden", readOnly && "opacity-50")}
      >
        {titleTailNode}
        {onDelete ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-destructive"
            disabled={readOnly}
            onClick={onDelete}
            aria-label={gt`Delete instance ${{ instanceId }}`}
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </span>
    </div>
  );

  // Provider status gets its own row instead of hanging under the name field.
  const statusContent = (
    <>
      <ProviderStatusDiagnostic detail={statusDiagnostic}>
        <div
          tabIndex={statusDiagnostic ? 0 : undefined}
          className="flex min-w-0 flex-wrap items-baseline gap-x-1.5"
        >
          {editorStatusNode}
        </div>
      </ProviderStatusDiagnostic>
      {restartNotice ? (
        <p aria-live="polite" className="text-xs leading-snug [overflow-wrap:anywhere]">
          {restartNotice}
        </p>
      ) : null}
      {versionAdvisory && onRunVersionAction ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <ProviderVersionUpdateAction
            advisory={versionAdvisory}
            isReinstall={isReinstall}
            isUpdating={isUpdating}
            progress={updateProgress}
            problem={updateProblem}
            stretch={false}
            onRun={onRunVersionAction}
          />
        </div>
      ) : null}
      {urlAuthAction && onAcceptUrlAuth ? (
        <div className="grid max-w-xl gap-1.5 pt-1 text-xs">
          <p>{urlAuthAction.message}</p>
          <code className="break-all text-2xs">{urlAuthAction.url}</code>
          <Button
            render={
              <a
                href={urlAuthAction.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => onAcceptUrlAuth(urlAuthAction)}
              />
            }
            size="xs"
            variant="outline"
            className="w-fit"
            disabled={readOnly}
          >
            <ExternalLinkIcon />
            <T>Continue authentication</T>
          </Button>
        </div>
      ) : null}
    </>
  );

  const runtimeFields = driverOption ? (
    <ProviderSettingsForm
      definition={driverOption}
      value={instance.config}
      idPrefix={`provider-instance-${instanceId}`}
      variant="settings"
      onChange={updateConfig}
      managed={instanceLocks && { keys: instanceLocks.configKeys, reason: instanceLocks.reason }}
      environmentId={environmentId}
    />
  ) : (
    <SettingsRow
      title={gt`Driver`}
      description={
        (instance.driver === "grok" ? liveProvider?.unavailableReason : undefined) ?? (
          <span>
            <T>
              This instance uses{" "}
              <code className="text-foreground">
                <Var>{String(instance.driver)}</Var>
              </code>
              , which is not available in this build. Its configuration is preserved.
            </T>
          </span>
        )
      }
    />
  );

  return (
    <>
      <SettingsSection title={displayName} icon={titleIconNode} headerAction={editorHeaderAction}>
        <SettingsRow title={gt`Status`} status={statusContent} />
        {pendingUpdates > 0 ? (
          <SettingsRow
            title={gt`Saving changes`}
            status={
              <span role="status" data-provider-instance-saving="true">
                <T>Saving...</T>
              </span>
            }
          />
        ) : saveFailed ? (
          <SettingsRow
            title={gt`Changes were not saved`}
            description={
              <span role="alert">
                <T>The previous settings are still active. Try again.</T>
              </span>
            }
          />
        ) : null}
        {showsN9HarnessConformance(instance) ? (
          <N9HarnessConformanceSection
            instanceId={instanceId}
            config={instance.config}
            environmentId={environmentId}
            readOnly={readOnly}
          />
        ) : null}
        <SettingsRow
          title={gt`Display name`}
          control={
            <div
              inert={readOnly}
              aria-disabled={readOnly || undefined}
              className={cn(
                "flex w-full min-w-0 items-center justify-end gap-2 @min-[32rem]/settings-row:w-auto",
                readOnly && "opacity-50 select-none",
              )}
            >
              <ProviderAccentColorPicker
                layout="inline"
                displayName={displayName}
                value={accentColor}
                onCommit={updateAccentColor}
              />
              <DraftInput
                id={`provider-instance-${instanceId}-display-name`}
                size="sm"
                className="min-w-0 flex-1 @min-[32rem]/settings-row:w-56"
                value={instance.displayName ?? ""}
                onCommit={updateDisplayName}
                placeholder={driverOption?.label ?? gt`Instance label`}
                spellCheck={false}
              />
            </div>
          }
        />
        {readsUsage ? (
          <SettingsRow
            title={gt`Usage access`}
            description={<UsageAccessReads driver={instance.driver} />}
            control={
              <Switch
                checked={instance.usageAccess === "allowed"}
                disabled={readOnly}
                onCheckedChange={(checked) => updateUsageAccess(Boolean(checked))}
                aria-label={gt`Usage access for ${{ provider: displayName }}`}
              />
            }
          />
        ) : null}
      </SettingsSection>

      {setup || environmentFields.length > 0 ? (
        <SettingsSection title={gt`Setup`}>
          {setup}
          {environmentFields.length > 0 ? (
            <div
              inert={readOnly}
              aria-disabled={readOnly || undefined}
              className={readOnly ? "opacity-50 select-none" : undefined}
            >
              {environmentFields.map((field) => (
                <ProviderEnvironmentFieldRow
                  key={field.name}
                  field={field}
                  variable={readProviderEnvironmentVariable(instance.environment, field.name)}
                  idPrefix={`provider-instance-${instanceId}`}
                  onCommit={updateEnvironmentField}
                  onSecretChange={updateEnvironmentFieldSecret}
                  onRemove={removeEnvironmentField}
                  managedReason={
                    instanceLocks?.wholeEnvironment ||
                    instanceLocks?.environmentNames.has(field.name)
                      ? instanceLocks.reason
                      : undefined
                  }
                  secretSources={secretSources}
                  environmentId={environmentId}
                />
              ))}
            </div>
          ) : null}
        </SettingsSection>
      ) : null}

      {instance.driver === "codex" && readCodexSetupMode(instance.config) === "managed" ? (
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          <FoldedSettingsSection
            key={instanceId}
            id={`provider-instance-${instanceId}-runtime`}
            title={gt`Runtime`}
            headerPlacement="outside"
          >
            {runtime ?? runtimeFields}
          </FoldedSettingsSection>
        </div>
      ) : !driverOption || deriveProviderSettingsFields(driverOption, undefined, m).length > 0 ? (
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          <FoldedSettingsSection
            key={instanceId}
            id={`provider-instance-${instanceId}-runtime`}
            title={gt`Runtime`}
            headerPlacement="outside"
          >
            {runtimeFields}
          </FoldedSettingsSection>
        </div>
      ) : null}

      <div
        inert={readOnly || instanceLocks?.wholeEnvironment}
        aria-disabled={readOnly || instanceLocks?.wholeEnvironment || undefined}
        className={readOnly ? "opacity-50 select-none" : undefined}
      >
        <FoldedSettingsSection
          key={instanceId}
          id={`provider-instance-${instanceId}-environment`}
          title={gt`Environment`}
          headerPlacement="outside"
        >
          {instanceLocks?.wholeEnvironment ? (
            <ManagedNotice>{instanceLocks.reason}</ManagedNotice>
          ) : null}
          <div className={instanceLocks?.wholeEnvironment ? "opacity-50" : undefined}>
            <ProviderEnvironmentSection
              environment={genericEnvironment}
              onChange={updateGenericEnvironment}
              secretSources={secretSources}
              environmentId={environmentId}
              managed={
                instanceLocks && {
                  names: instanceLocks.environmentNames,
                  reason: instanceLocks.reason,
                }
              }
            />
          </div>
        </FoldedSettingsSection>
      </div>
      {environmentId !== undefined && liveProvider?.driver === "acpRegistry" ? (
        <AcpSessionManagementSection
          environmentId={environmentId}
          instanceId={instanceId}
          provider={liveProvider}
          projects={acpProjects}
          readOnly={readOnly}
        />
      ) : null}

      {driverOption !== undefined ? (
        <FoldedSettingsSection
          key={instanceId}
          id={`provider-instance-${instanceId}-models`}
          title={gt`Models`}
          headerPlacement="outside"
        >
          <div className="px-3 py-3 sm:px-4">
            <p className="mb-3 text-xs text-muted-foreground">
              <T>
                Model preferences and custom models are saved on the selected environment and shared
                across connected devices.
              </T>
            </p>
            {environmentId !== undefined &&
            driverKind !== null &&
            relayDiscoveryProtocol !== null ? (
              <ProviderRelayModelSync
                key={instanceId}
                environmentId={environmentId}
                instanceId={instanceId}
                driverKind={driverKind}
                protocol={relayDiscoveryProtocol}
                baseUrl={relayDiscoveryBaseUrl}
                environment={instance.environment}
                usesSecretReference={
                  driverKind === "n9" &&
                  isSecretReference(
                    instance.config !== null && typeof instance.config === "object"
                      ? (instance.config as Record<string, unknown>).apiKey
                      : undefined,
                  )
                }
                customModels={customModels}
                onSyncRelay={saveCustomModelsRelaySync}
                onUpdateConfigKey={(key, value) =>
                  updateConfig(nextConfigBlobWithValue(instance.config, key, value))
                }
                onUpdateEnvironment={updateEnvironment}
                disabled={readOnly || relayLocked}
                managedReason={relayManagedReason}
                inheritedEndpoint={liveProvider?.auth.endpoint}
              />
            ) : null}
            <ProviderModelsSection
              canManageCustomModels={!readOnly}
              canWritePreferences={canWriteSettings}
              instanceId={instanceId}
              driverKind={driverKind}
              models={modelsForDisplay}
              customModels={customModels}
              hiddenModels={hiddenModels}
              favoriteModels={favoriteModels}
              modelOrder={modelOrder}
              onChange={updateCustomModels}
              onHiddenModelsChange={onHiddenModelsChange}
              onFavoriteModelsChange={onFavoriteModelsChange}
              onToggleFavorite={onToggleFavorite}
              onModelOrderChange={onModelOrderChange}
            />
          </div>
        </FoldedSettingsSection>
      ) : null}
    </>
  );
}
