/**
 * 职责：手机端新建房间表单的模型解析纯逻辑：按首个挂载目录所属项目解析默认模型与可用模型选项。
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

import { buildModelOptions, type ModelOption } from "../../lib/modelOptions";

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

function selectionMatches(
  config: ServerConfig | null | undefined,
  option: ModelOption,
  selection: ModelSelection,
): boolean {
  if (option.selection.instanceId !== selection.instanceId) return false;
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const selectedModel = provider?.models.find(
    (candidate) =>
      candidate.slug === selection.model ||
      candidate.aliases?.some((alias) => alias.toLowerCase() === selection.model.toLowerCase()) ===
        true,
  );
  const slug = selectedModel?.slug ?? selection.model;
  return option.slug === slug || option.selection.model === slug;
}

export function roomFormModelState(
  config: ServerConfig | null | undefined,
  project: RoomFormProject | null,
  selectedModel: ModelSelection | null,
): RoomFormModelState {
  const projectId = project?.id ?? null;
  const defaultSelection = resolveRoomDefaultModelSelection({
    settings: config?.settings ?? DEFAULT_SERVER_SETTINGS,
    providers: config?.providers ?? [],
    projectId,
    project,
    now: Date.now(),
    ...(project?.workspaceRoot === undefined ? {} : { workspaceRoot: project.workspaceRoot }),
  });
  const options = buildModelOptions(
    config,
    selectedModel ?? defaultSelection,
    undefined,
    projectId,
  );
  const defaultOption =
    defaultSelection === null
      ? null
      : (options.find((option) => selectionMatches(config, option, defaultSelection)) ?? null);
  const foundSelected =
    selectedModel === null
      ? null
      : (options.find((option) => selectionMatches(config, option, selectedModel)) ?? null);
  const selectedOption =
    foundSelected !== null && foundSelected.isUnavailable !== true ? foundSelected : null;
  const explicitSelection =
    selectedOption === null
      ? null
      : defaultOption !== null && selectedOption.key === defaultOption.key
        ? null
        : {
            ...selectedOption.selection,
            ...(selectedModel?.options?.length ? { options: selectedModel.options } : {}),
          };
  return {
    options,
    defaultSelection,
    defaultOption,
    selectedOption,
    explicitSelection,
  };
}

export function isDefaultModelRoomError(message: string | null | undefined): boolean {
  return typeof message === "string" && message.trim() === DEFAULT_MODEL_ROOM_ERROR;
}

export function roomFormModelField(selection: ModelSelection | null): {
  readonly modelSelection?: ModelSelection;
} {
  return selection === null ? {} : { modelSelection: selection };
}
