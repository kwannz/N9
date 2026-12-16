import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ServerSettingsPatch,
} from "@n9tools/contracts";
import { pickModelSelection } from "@n9tools/shared/model";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import { useGT } from "gt-react";
import { BotIcon, XIcon } from "lucide-react";

import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { getTriggerDisplayModelName } from "./providerIconUtils";

/**
 * Picks the model `delegate_task` children use when the agent names none. It edits the same
 * setting as Settings → Threads → Subagent model: the project's override when it has one.
 */
export function ComposerSubagentModelPicker(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  threadSelection: ModelSelection;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  size: ComposerControlSize;
  disabled: boolean;
}) {
  const gt = useGT();
  const settings = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.settings ?? null,
  );
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  if (settings === null) return null;
  const resolved = resolveProjectSettings(settings, props.projectId);
  const stored = resolved.settings.subagentModelSelection;
  const fromProject =
    props.projectId !== null && resolved.sources.subagentModelSelection === "project";
  const active = stored ?? props.threadSelection;
  const entry = props.instanceEntries.find(
    (candidate) => candidate.instanceId === active.instanceId,
  );
  const option = props.modelOptionsByInstance
    .get(active.instanceId)
    ?.find((candidate) => candidate.slug === active.model);
  const modelName =
    option === undefined ? active.model : getTriggerDisplayModelName(option, entry?.driverKind);
  const label =
    stored === null ? gt`Subagents: same model` : gt`Subagents: ${{ model: modelName }}`;

  const write = (next: ModelSelection | null) => {
    const projectId = props.projectId;
    const patch: ServerSettingsPatch =
      fromProject && projectId !== null
        ? {
            // Replaces only this project's override set.
            projectSettingsOverrides: {
              [projectId]: {
                ...settings.projectSettingsOverrides[projectId],
                subagentModelSelection: next,
              },
            },
          }
        : { subagentModelSelection: next };
    void updateSettings({ environmentId: props.environmentId, input: { patch } }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Subagent model not saved`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
    });
  };

  return (
    <span data-composer-subagent-model className="flex min-w-0 shrink items-center">
      <ProviderModelPicker
        environmentId={props.environmentId}
        compact
        isComposerOwned
        activeInstanceId={active.instanceId}
        model={active.model}
        lockedProvider={null}
        instanceEntries={props.instanceEntries}
        modelOptionsByInstance={props.modelOptionsByInstance}
        size={props.size}
        disabled={props.disabled || !canUpdate}
        triggerLabel={label}
        triggerAriaLabel={gt`Subagent model: ${{ model: stored === null ? gt`same model as this thread` : modelName }}`}
        triggerPrefix={<ComposerControlIcon icon={BotIcon} size={props.size} />}
        triggerClassName="min-w-0 shrink text-muted-foreground"
        onInstanceModelChange={(instanceId, model) =>
          write(pickModelSelection(stored, instanceId, model))
        }
      />
      {stored !== null && canUpdate ? (
        <SharedTooltipTrigger
          render={
            <ComposerControl
              size={props.size}
              className="px-1"
              aria-label={gt`Subagents use this thread's model`}
              disabled={props.disabled}
              onClick={() => write(null)}
            />
          }
          label={gt`Subagents use this thread's model`}
        >
          <ComposerControlIcon icon={XIcon} size={props.size} />
        </SharedTooltipTrigger>
      ) : null}
    </span>
  );
}
