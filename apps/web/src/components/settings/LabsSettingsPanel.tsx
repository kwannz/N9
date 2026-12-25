import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@n9tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { Link } from "@tanstack/react-router";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  type DynamicWorkflowScaleSuggestion,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  type ModelSelection,
  type ProviderInstanceId,
} from "@n9tools/contracts";
import { createModelSelection, pickModelSelection } from "@n9tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useRoomsLabsEnabled, useSetRoomsLabsEnabled } from "../rooms/roomLabs";
import { useN9ConnectAuthPrompt } from "../clerk/useN9ConnectAuthPrompt";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  getRequirementsRoutingUnsupportedReason,
  resolveRequirementsSeedSelection,
} from "./processModelRouting.logic";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { threadPopoutsSupported } from "~/threadPopoutStore";

/** Temporarily pause guest links in Labs UI; existing default is already false. */
const GUEST_LINKS_PAUSED = true;

/** Features still settling in. */
export function LabsSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection id="beta" title={gt`Beta`}>
        <ThreadGroupsRow />
        {threadPopoutsSupported ? <ThreadPopoutWindowsRow /> : null}
        {/* Clerk is only mounted when this build has N9 Connect. */}
        {GUEST_LINKS_PAUSED ? null : hasCloudPublicConfig() ? (
          <GuestLinksRowWithSignIn />
        ) : (
          <GuestLinksRow />
        )}
        <WorkflowsRow />
        <ProcessModelRows />
        <DynamicWorkflowKeywordRow />
        <DynamicWorkflowScaleRow />
        <WorkflowSkippedRunsRow />
        <RoomsRow />
        <BackgroundCompactionRow />
        <McpGatewayRow />
        <N9HarnessRow />
        <SimlockHostsRow />
        <FastWorktreeCheckoutRow />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function ThreadGroupsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-groups")}
      settingKeys={["threadGroupsEnabled"]}
      description={gt`Keep this machine's related threads together in the sidebar, with threads from other projects and machines. Its agents can read and change groups. Turn it on for each machine. While off, its threads keep their groups but nothing shows them.`}
      control={
        <ScopedSwitch
          settingKeys={["threadGroupsEnabled"]}
          checked={settings.threadGroupsEnabled}
          onCheckedChange={(checked) => updateSettings({ threadGroupsEnabled: Boolean(checked) })}
          aria-label={gt`Thread groups`}
        />
      }
    />
  );
}

function ThreadPopoutWindowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("thread-popout-windows")}
      devicePreference
      description={gt`Open a thread in its own window, from its title or right-click menu.`}
      control={
        <Switch
          checked={settings.threadPopoutWindowsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ threadPopoutWindowsEnabled: Boolean(checked) })
          }
          aria-label={gt`Thread pop-out windows`}
        />
      }
    />
  );
}

/** Signed out of N9 Connect, the row offers to sign in instead of its switch. */
function N9HarnessRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("n9-harness")}
      settingKeys={["n9HarnessEnabled"]}
      description={gt`Run an OpenAI-compatible or Anthropic-compatible endpoint as a provider on Pi. Add endpoints under Providers after enabling this.`}
      control={
        <ScopedSwitch
          settingKeys={["n9HarnessEnabled"]}
          checked={settings.n9HarnessEnabled}
          onCheckedChange={(checked) => updateSettings({ n9HarnessEnabled: Boolean(checked) })}
          aria-label={gt`N9 Harness`}
        />
      }
    />
  );
}

function GuestLinksRowWithSignIn() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useN9ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={gt`Share a thread with a guest who watches it live in a browser and sends messages you approve. Sign in to N9 Connect to use guest links.`}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through N9 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without N9 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={
        <T>
          Share a thread with a guest who watches it live in a browser and sends messages you
          approve. Needs N9 Connect: sign in and link this machine in{" "}
          <Link to="/settings/access" className="underline underline-offset-2">
            Sharing & access
          </Link>
          . Turning it off stops every guest link.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={gt`Guest links`}
        />
      }
    />
  );
}

function ProcessModelRows() {
  const settings = useScopedSettings();
  if (!settings.workflowsEnabled) return null;
  return (
    <>
      <ProcessModeDefaultRow />
      <ProcessModelRow kind="requirements" />
      <ProcessModelRow kind="builder" />
      <ProcessModelRow kind="interrogate" />
      <ProcessRoleModelsRow />
    </>
  );
}

function ProcessModeDefaultRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["processModeDefault"]);
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("process-mode-default")}
      settingKeys={["processModeDefault"]}
      description={gt`Start new threads with process mode on. Process mode lets a message route into a built-in process.`}
      resetAction={
        mixed || settings.processModeDefault !== DEFAULT_SERVER_SETTINGS.processModeDefault ? (
          <SettingResetButton
            ariaLabel={gt`Reset default process mode to default`}
            onClick={() =>
              updateSettings({ processModeDefault: DEFAULT_SERVER_SETTINGS.processModeDefault })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["processModeDefault"]}
          checked={settings.processModeDefault}
          onCheckedChange={(checked) => updateSettings({ processModeDefault: Boolean(checked) })}
          aria-label={gt`Process mode by default`}
        />
      }
    />
  );
}

export function ProcessModelRow({
  kind,
}: {
  readonly kind: "requirements" | "builder" | "interrogate" | "subagent";
}) {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const { environment, connectedEnvironments, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProviders();
  const settingKey =
    kind === "requirements"
      ? "requirementsModelSelection"
      : kind === "builder"
        ? "builderModelSelection"
        : kind === "subagent"
          ? "subagentModelSelection"
          : "interrogateModelSelection";
  const mixed = useScopedSettingsMixed([settingKey]);
  const environmentId = environment?.environmentId ?? null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const providerSnapshots = connectedEnvironments.flatMap((candidate) => {
    const providers = providersByEnvironment.get(candidate.environmentId);
    return providers === undefined ? [] : [providers];
  });
  const entries = providerInstanceEntriesFor(serverProviders, settings, target?.projectId ?? null);
  const selectable = entries.some((entry) => entry.enabled && entry.isAvailable);
  const seedSelection =
    kind === "requirements"
      ? resolveRequirementsSeedSelection({
          providers: serverProviders,
          settings,
          projectId: target?.projectId ?? null,
        })
      : resolveProjectDefaultProviderModelSelection(
          serverProviders,
          settings,
          target?.projectId ?? null,
        );
  const stored = settings[settingKey];
  const usesModel = stored !== null;
  const activeSelection = stored ?? seedSelection;
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    serverProviders,
    activeSelection?.instanceId,
    activeSelection?.model,
  );
  const activeEntry = activeSelection
    ? entries.find((entry) => entry.instanceId === activeSelection.instanceId)
    : undefined;
  const scopedModelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const modelDisabledReason = (instanceId: ProviderInstanceId, model: string) => {
    if (kind === "requirements") {
      const unsupported = getRequirementsRoutingUnsupportedReason(
        { providersByEnvironment: providerSnapshots, instanceId, model },
        gt`This model does not support one-shot text routing.`,
      );
      if (unsupported !== null) return unsupported;
    }
    return scopedModelDisabledReason(instanceId, model);
  };
  const searchId =
    kind === "requirements"
      ? "process-requirements-model"
      : kind === "builder"
        ? "process-builder-model"
        : kind === "subagent"
          ? "subagent-model"
          : "process-interrogate-model";
  const description =
    kind === "requirements"
      ? gt`Model for requirements clarification, follow-up questions, and architecture review. Off uses the thread's default model.`
      : kind === "builder"
        ? gt`Model for 0→1 scaffolding and code implementation. Off uses the thread's default model.`
        : kind === "subagent"
          ? gt`Model for subagents an agent delegates without naming a model. Off uses the parent thread's model.`
          : gt`Model for adversarial review and verification. Off uses the thread's model or picks reviewers across drivers automatically.`;
  const ariaLabel =
    kind === "requirements"
      ? gt`Requirements and architecture model`
      : kind === "builder"
        ? gt`0→1 and code implementation model`
        : kind === "subagent"
          ? gt`Subagent model`
          : gt`Adversarial review and verification model`;
  const connectMessage =
    kind === "requirements"
      ? gt`Connect an environment to choose its requirements and architecture model.`
      : kind === "builder"
        ? gt`Connect an environment to choose its 0→1 and code implementation model.`
        : kind === "subagent"
          ? gt`Connect an environment to choose its subagent model.`
          : gt`Connect an environment to choose its adversarial review and verification model.`;
  const savedErrorTitle =
    kind === "requirements"
      ? gt`Requirements model not saved`
      : kind === "builder"
        ? gt`Builder model not saved`
        : kind === "subagent"
          ? gt`Subagent model not saved`
          : gt`Adversarial review model not saved`;
  const resetLabel =
    kind === "requirements"
      ? gt`Reset requirements model to default`
      : kind === "builder"
        ? gt`Reset 0→1 and code implementation model to default`
        : kind === "subagent"
          ? gt`Reset subagent model to default`
          : gt`Reset adversarial review model to default`;
  const writeSelection = (next: ModelSelection | null) => {
    switch (settingKey) {
      case "requirementsModelSelection":
        updateSettings({ requirementsModelSelection: next });
        return;
      case "builderModelSelection":
        updateSettings({ builderModelSelection: next });
        return;
      case "interrogateModelSelection":
        updateSettings({ interrogateModelSelection: next });
        return;
      case "subagentModelSelection":
        updateSettings({ subagentModelSelection: next });
        return;
    }
  };
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting(searchId)}
      settingKeys={[settingKey]}
      description={description}
      resetAction={
        mixed || stored !== null ? (
          <SettingResetButton ariaLabel={resetLabel} onClick={() => writeSelection(null)} />
        ) : null
      }
      control={
        !hasServerTargets ? (
          <span className="text-sm text-muted-foreground">{connectMessage}</span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {!selectable ? (
              <span className="text-sm text-muted-foreground">
                <T>No providers available.</T>
              </span>
            ) : null}
            {(usesModel || mixed) && activeSelection !== null && selectable ? (
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={activeSelection.instanceId}
                model={activeSelection.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={modelOptionsByInstance}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={ariaLabel}
                {...(mixed ? { triggerLabel: gt`Mixed` } : {})}
                getModelDisabledReason={modelDisabledReason}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = modelDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: savedErrorTitle,
                      description: reason,
                    });
                    return;
                  }
                  writeSelection(
                    pickModelSelection(mixed ? null : activeSelection, instanceId, model),
                  );
                }}
              />
            ) : null}
            {usesModel && activeSelection !== null && activeEntry !== undefined && !mixed ? (
              <TraitsPicker
                hideUltracode={false}
                provider={activeEntry.driverKind}
                models={activeEntry.models}
                model={activeSelection.model}
                modelOptions={activeSelection.options ?? []}
                allowPromptInjectedEffort={false}
                includePlanAgent={selectsPlanAgent(activeSelection.options)}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  writeSelection(
                    createModelSelection(
                      activeSelection.instanceId,
                      activeSelection.model,
                      options,
                    ),
                  )
                }
              />
            ) : null}
            <Switch
              mixed={mixed}
              checked={mixed ? false : usesModel}
              disabled={!usesModel && (!selectable || seedSelection === null)}
              onCheckedChange={(checked) => {
                if (!checked) {
                  writeSelection(null);
                  return;
                }
                if (seedSelection === null) return;
                const reason = modelDisabledReason(seedSelection.instanceId, seedSelection.model);
                if (reason) {
                  toastManager.add({
                    type: "error",
                    title: savedErrorTitle,
                    description: reason,
                  });
                  return;
                }
                writeSelection(
                  createModelSelection(
                    seedSelection.instanceId,
                    seedSelection.model,
                    seedSelection.options,
                  ),
                );
              }}
              aria-label={ariaLabel}
            />
          </div>
        )
      }
    />
  );
}

function ProcessRoleModelsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["roleModels"]);
  const edited = useRef(false);
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("process-role-models")}
      settingKeys={["roleModels"]}
      description={gt`One role per line, such as judgment: model or builder: model effort. Used for process judgment, implementation, and reviewer seats.`}
      resetAction={
        mixed || settings.roleModels !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset role models to default`}
            onClick={() => updateSettings({ roleModels: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${mixed}:${settings.roleModels}`}
          rows={4}
          defaultValue={mixed ? "" : settings.roleModels}
          placeholder={
            mixed
              ? gt`Mixed. Enter role models to apply to all selected targets.`
              : gt`judgment: claude-opus-4-8\nbuilder: gpt-5.6`
          }
          aria-label={gt`Role models`}
          onChange={() => {
            edited.current = true;
          }}
          onBlur={(event) => {
            const value = event.currentTarget.value.trim();
            if (edited.current && (mixed || value !== settings.roleModels)) {
              updateSettings({ roleModels: value });
            }
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}

function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt`Run multi-step workflows from files in the workflows folder of this server's N9 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.`}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt`Workflows`}
        />
      }
    />
  );
}

/** 房间是本设备的 Labs 入口：开关只影响这个浏览器里的入口，不动服务端能力。 */
function RoomsRow() {
  const gt = useGT();
  const enabled = useRoomsLabsEnabled();
  const setEnabled = useSetRoomsLabsEnabled();
  return (
    <SettingsRow
      id="rooms-labs"
      title={gt`Rooms`}
      devicePreference
      description={gt`Gather several bot threads onto one room timeline, address members with @ to collaborate, and review and accept cross-member request proposals in the room. Open rooms from the command palette while this is on.`}
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label={gt`Rooms`}
        />
      }
    />
  );
}

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

function WorkflowSkippedRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={gt`How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.`}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            ariaLabel={gt`Reset skipped runs kept to default`}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : kept}
            min={0}
            max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
              updateSettings({ workflowSkippedRunsKept: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Skipped runs kept`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

/** The keyword works only while Workflows are on, so its row follows the switch that turns them on. */
function DynamicWorkflowKeywordRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("dynamic-workflow-keyword")}
      settingKeys={["dynamicWorkflowKeywordEnabled"]}
      description={gt`A standalone ultracode: in a message you type allows the agent to plan a dynamic workflow for that task. Inside backticks or a code block it is ordinary text. The agent still asks for approval according to the thread's runtime mode.`}
      control={
        <ScopedSwitch
          settingKeys={["dynamicWorkflowKeywordEnabled"]}
          checked={settings.dynamicWorkflowKeywordEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ dynamicWorkflowKeywordEnabled: Boolean(checked) })
          }
          aria-label={gt`Dynamic workflow keyword`}
        />
      }
    />
  );
}

const DYNAMIC_WORKFLOW_SCALES: ReadonlyArray<DynamicWorkflowScaleSuggestion> = [
  "small",
  "medium",
  "large",
  "unrestricted",
];

/** The size hint the permission reminder gives the model; never a hard limit. */
function DynamicWorkflowScaleRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const scaleLabel = (scale: DynamicWorkflowScaleSuggestion): string => {
    switch (scale) {
      case "small":
        return gt`Small`;
      case "medium":
        return gt`Medium`;
      case "large":
        return gt`Large`;
      case "unrestricted":
        return gt`Unrestricted`;
    }
  };
  const scaleDetail = (scale: DynamicWorkflowScaleSuggestion): string => {
    switch (scale) {
      case "small":
        return gt`fewer than 5 agents`;
      case "medium":
        return gt`about 10 agents`;
      case "large":
        return gt`about 50 agents`;
      case "unrestricted":
        return gt`no agent-count suggestion`;
    }
  };
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("dynamic-workflow-scale")}
      settingKeys={["dynamicWorkflowScaleSuggestion"]}
      description={gt`How large a dynamic workflow the agent is nudged to plan. This is a suggestion to the model, not a cap.`}
      control={
        <Select
          value={settings.dynamicWorkflowScaleSuggestion}
          onValueChange={(value) =>
            updateSettings({
              dynamicWorkflowScaleSuggestion: value as DynamicWorkflowScaleSuggestion,
            })
          }
        >
          <SelectTrigger
            size="sm"
            className="w-36"
            aria-label={gt`Dynamic workflow scale suggestion`}
          >
            <SelectValue>{scaleLabel(settings.dynamicWorkflowScaleSuggestion)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {DYNAMIC_WORKFLOW_SCALES.map((scale) => (
              <SelectItem key={scale} value={scale}>
                {scaleLabel(scale)} - {scaleDetail(scale)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function BackgroundCompactionRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("background-compaction-beta")}
      settingKeys={["backgroundCompactionEnabled"]}
      description={m(backgroundCompactionDescription)}
      control={
        <ScopedSwitch
          settingKeys={["backgroundCompactionEnabled"]}
          checked={settings.backgroundCompactionEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ backgroundCompactionEnabled: Boolean(checked) })
          }
          aria-label={gt`Background compaction`}
        />
      }
    />
  );
}

function McpGatewayRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("mcp-gateway-beta")}
      settingKeys={["mcpGatewayEnabled"]}
      description={gt`Agents reach HTTP MCP servers through N9, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.`}
      control={
        <ScopedSwitch
          settingKeys={["mcpGatewayEnabled"]}
          checked={settings.mcpGatewayEnabled}
          onCheckedChange={(checked) => updateSettings({ mcpGatewayEnabled: Boolean(checked) })}
          aria-label={gt`MCP gateway`}
        />
      }
    />
  );
}

function SimlockHostsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <T>
          Let the Device panel lease simulators and emulators from your own{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          pool, added in{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            Devices
          </Link>
          . An alpha that may change or break. N9 never installs Simlock.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={gt`Simlock device hosts`}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt`On a Mac, clone new worktrees from a checkout cached in the N9 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt`Fast worktree checkout`}
        />
      }
    />
  );
}
