/**
 * 职责：Nitro 端新建房间表单的模型解析纯逻辑：按首个挂载目录所属项目解析默认模型、可用模型选项与菜单项。
 * 边界：只处理配置与契约值，不依赖 React 或渲染层；实际发送给服务端的 modelSelection 可选。
 */
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type ProjectId,
  type ServerConfig,
} from "@n9tools/contracts";
import type { LegacyProjectSettingsFields } from "@n9tools/shared/projectSettings";
import { resolveRoomDefaultModelSelection } from "@n9tools/shared/roomModelDefaults";

import {
  buildModelOptions,
  findModelOption,
  isModelSelectionUnavailable,
  type ModelOption,
} from "../modelPicker/modelOptions.ts";

export const DEFAULT_MODEL_ROOM_ERROR =
  "Choose a default model in Settings before creating a room in this folder.";

export type RoomFormProject = LegacyProjectSettingsFields & {
  readonly id: ProjectId;
  readonly workspaceRoot?: string | undefined;
};

export interface RoomFormModelState {
  readonly options: ReadonlyArray<ModelOption>;
  readonly defaultSelection: ModelSelection | null;
  readonly defaultOption: ModelOption | null;
  readonly selectedOption: ModelOption | null;
  readonly explicitSelection: ModelSelection | null;
}

export function roomFormModelState(
  config: ServerConfig | null | undefined,
  project: RoomFormProject | null,
  selectedModel: ModelSelection | null,
): RoomFormModelState {
  const current = config ?? null;
  const projectId = project?.id ?? null;
  const defaultSelection = resolveRoomDefaultModelSelection({
    settings: current?.settings ?? DEFAULT_SERVER_SETTINGS,
    providers: current?.providers ?? [],
    projectId,
    project,
    now: Date.now(),
    ...(project?.workspaceRoot === undefined ? {} : { workspaceRoot: project.workspaceRoot }),
  });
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

export interface RoomModelMenuItem {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly on: boolean;
  readonly disabled: boolean;
}

/** Menu rows for the room host model picker. The default row and model rows are mutually exclusive. */
export function roomModelMenuItems(input: {
  readonly options: ReadonlyArray<ModelOption>;
  readonly selectedKey: string | null;
  readonly defaultOptionKey: string | null;
  readonly defaultSelectionExists: boolean;
  readonly defaultGroup: string;
  readonly defaultLabel: string;
}): ReadonlyArray<RoomModelMenuItem> {
  const defaultOn =
    input.defaultSelectionExists &&
    (input.selectedKey === null || input.selectedKey === input.defaultOptionKey);
  const items: Array<RoomModelMenuItem> = [];
  if (input.defaultSelectionExists) {
    items.push({
      id: "__room_default__",
      title: input.defaultLabel,
      group: input.defaultGroup,
      on: defaultOn,
      disabled: false,
    });
  }
  for (const option of input.options) {
    items.push({
      id: option.key,
      title: option.label,
      group: option.providerLabel,
      on: !defaultOn && option.key === input.selectedKey,
      disabled: false,
    });
  }
  return items;
}

export function roomFormModelField(selection: ModelSelection | null): {
  readonly modelSelection?: ModelSelection;
} {
  return selection === null ? {} : { modelSelection: selection };
}

export function isDefaultModelRoomError(message: string | null | undefined): boolean {
  return typeof message === "string" && message.trim() === DEFAULT_MODEL_ROOM_ERROR;
}
