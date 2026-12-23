/**
 * 职责：Nitro 端新建房间表单的模型解析纯逻辑：按首个挂载目录所属项目解析默认模型与可用模型选项。
 * 边界：只处理配置与契约值，不依赖 React 或渲染层；实际发送给服务端的 modelSelection 可选。
 */
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type ProjectId,
  type ServerConfig,
} from "@n9tools/contracts";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@n9tools/shared/projectSettings";

import {
  buildModelOptions,
  findModelOption,
  isModelSelectionUnavailable,
  type ModelOption,
} from "../modelPicker/modelOptions.ts";

export const DEFAULT_MODEL_ROOM_ERROR =
  "Choose a default model in Settings before creating a room in this folder.";

export interface RoomFormModelState {
  readonly options: ReadonlyArray<ModelOption>;
  readonly defaultSelection: ModelSelection | null;
  readonly defaultOption: ModelOption | null;
  readonly selectedOption: ModelOption | null;
  readonly explicitSelection: ModelSelection | null;
}

export function roomFormModelState(
  config: ServerConfig | null | undefined,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
  selectedModel: ModelSelection | null,
): RoomFormModelState {
  const current = config ?? null;
  const projectId = project?.id ?? null;
  const settings = resolveProjectSettings(
    current?.settings ?? DEFAULT_SERVER_SETTINGS,
    projectId,
    project ?? undefined,
  ).settings;
  const defaultSelection = resolveSelectableDefault(
    current,
    settings.defaultModelSelection ?? null,
    projectId,
  );
  const options = buildModelOptions(current, selectedModel ?? defaultSelection, projectId);
  const defaultOption = findModelOption(current, options, defaultSelection);
  const foundSelected = findModelOption(current, options, selectedModel);
  const usableSelected =
    selectedModel === null ||
    foundSelected === null ||
    isModelSelectionUnavailable(current, selectedModel, projectId)
      ? null
      : foundSelected;
  const explicitSelection =
    usableSelected === null
      ? null
      : defaultOption !== null && usableSelected.key === defaultOption.key
        ? null
        : {
            ...usableSelected.selection,
            ...(selectedModel?.options?.length ? { options: selectedModel.options } : {}),
          };
  return {
    options,
    defaultSelection,
    defaultOption,
    selectedOption: usableSelected,
    explicitSelection,
  };
}

function resolveSelectableDefault(
  config: ServerConfig | null | undefined,
  selection: ModelSelection | null,
  projectId: ProjectId | null,
): ModelSelection | null {
  if (selection === null) return null;
  if (config === null || config === undefined) return selection;
  return isModelSelectionUnavailable(config, selection, projectId) ? null : selection;
}

export function roomFormModelField(selection: ModelSelection | null): {
  readonly modelSelection?: ModelSelection;
} {
  return selection === null ? {} : { modelSelection: selection };
}

export function isDefaultModelRoomError(message: string | null | undefined): boolean {
  return typeof message === "string" && message.trim() === DEFAULT_MODEL_ROOM_ERROR;
}
