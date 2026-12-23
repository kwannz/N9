import {
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@n9tools/contracts";

import {
  advertisedProviderModel,
  antigravitySuffixedProviderModel,
  providerModelCatalogSwitchedByOptions,
  withWorkspaceProviderModels,
} from "./model.ts";
import { resolveProjectSettings, type LegacyProjectSettingsFields } from "./projectSettings.ts";
import { exhaustedUsageWindow, resolveNewThreadModelSelection } from "./usageLimits.ts";

export interface RoomModelProject extends LegacyProjectSettingsFields {
  readonly id: ProjectId;
  readonly workspaceRoot?: string | undefined;
}

/** A model selection a room host can use: its provider is installed, signed in and enabled for the project. */
function isRoomModelSelectionUsable(input: {
  readonly selection: ModelSelection | null;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
}): boolean {
  const selection = input.selection;
  if (selection === null) return false;
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (provider === undefined) return false;
  if (
    !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, selection.instanceId)
  ) {
    return false;
  }
  if (
    !provider.enabled ||
    !provider.installed ||
    provider.auth.status === "unauthenticated" ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    !isProviderAvailable(provider)
  ) {
    return false;
  }
  if (provider.models.length === 0) return true;
  const advertised = advertisedProviderModel(provider, selection.model);
  if (advertised === undefined) {
    const suffixed = antigravitySuffixedProviderModel(provider, selection.model);
    const switched = providerModelCatalogSwitchedByOptions(
      provider,
      selection.model,
      selection.options,
    );
    if (suffixed === undefined && switched === undefined) return false;
  }
  const model =
    advertised ??
    (() => {
      const suffixed = antigravitySuffixedProviderModel(provider, selection.model);
      return suffixed === undefined
        ? undefined
        : provider.models.find((candidate) => candidate.slug === suffixed.model);
    })();
  return model?.isLegacy !== true;
}

/**
 * The default model a room host uses in a project: project settings merged with the folder,
 * usage-limit fallback, then a usable configured fallback when the configured default cannot run
 * in this project. Clients and the server share this to keep room dialogs and creates aligned.
 */
export function resolveRoomDefaultModelSelection(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly project?: RoomModelProject | null;
  readonly workspaceRoot?: string | undefined;
  readonly now: number;
}): ModelSelection | null {
  const resolved = resolveProjectSettings(
    input.settings,
    input.projectId,
    input.project ?? undefined,
  ).settings;
  const providers = withWorkspaceProviderModels(
    input.providers,
    input.workspaceRoot ?? input.project?.workspaceRoot,
  );
  const now = input.now;
  const selection = resolveNewThreadModelSelection({
    defaultSelection: resolved.defaultModelSelection,
    fallbackSelection: resolved.fallbackModelSelection,
    providers,
    settings: resolved,
    projectId: input.projectId,
    now,
  }).selection;
  if (selection === null) return null;
  const usable = (candidate: ModelSelection | null) =>
    isRoomModelSelectionUsable({
      selection: candidate,
      settings: resolved,
      providers,
      projectId: input.projectId,
    });
  if (usable(selection)) return selection;
  const fallback = resolved.fallbackModelSelection;
  if (fallback !== null && fallback !== selection && usable(fallback)) {
    const fallbackProvider = providers.find(
      (provider) => provider.instanceId === fallback.instanceId,
    );
    if (exhaustedUsageWindow(fallbackProvider, now, fallback.model) === undefined) {
      return fallback;
    }
  }
  return null;
}
