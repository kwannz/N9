import type {
  ModelSelection,
  ProjectId,
  ServerSettings,
  ServerSettingsPatch,
} from "@n9tools/contracts";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";

/** The model `delegate_task` children use when the agent names none; null inherits the parent's. */
export function resolveSubagentModel(settings: ServerSettings, projectId: ProjectId | null) {
  const resolved = resolveProjectSettings(settings, projectId);
  return {
    selection: resolved.settings.subagentModelSelection,
    fromProject: projectId !== null && resolved.sources.subagentModelSelection === "project",
  };
}

/** Writes where the value comes from: the project's override when it has one, else the environment. */
export function subagentModelPatch(
  settings: ServerSettings,
  projectId: ProjectId | null,
  next: ModelSelection | null,
): ServerSettingsPatch {
  if (projectId === null || !resolveSubagentModel(settings, projectId).fromProject) {
    return { subagentModelSelection: next };
  }
  // Replaces only this project's override set.
  return {
    projectSettingsOverrides: {
      [projectId]: {
        ...settings.projectSettingsOverrides[projectId],
        subagentModelSelection: next,
      },
    },
  };
}
