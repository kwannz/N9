/**
 * 职责：手机端新建房间表单的模型解析纯逻辑：按首个挂载目录所属项目解析默认模型与可用模型选项。
 * 边界：只处理配置与契约值，不依赖 React 或渲染层；实际发送给服务端的 modelSelection 可选。
 */
import type { ModelSelection, ProjectId, ServerConfig } from "@n9tools/contracts";
import {
  ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
  resolveRoomDefaultModelSelectionResult,
  validateRoomModelSelection,
  type RoomModelIssue,
} from "@n9tools/shared/roomModelDefaults";
import type { LegacyProjectSettingsFields } from "@n9tools/shared/projectSettings";

import { buildModelOptions, serverConfigForCwd, type ModelOption } from "../../lib/modelOptions";

export const DEFAULT_MODEL_ROOM_ERROR = ROOM_DEFAULT_MODEL_MISSING_MESSAGE;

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
  readonly status: "loading" | "ready";
  readonly issue: RoomModelIssue | null;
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
  options: {
    readonly now?: number;
    readonly workspaceScanning?: boolean;
  } = {},
): RoomFormModelState {
  const current = config ?? null;
  if (current === null) {
    return {
      options: [],
      defaultSelection: null,
      defaultOption: null,
      selectedOption: null,
      explicitSelection: null,
      status: "loading",
      issue: null,
    };
  }
  const projectId = project?.id ?? null;
  const workspaceRoot = project?.workspaceRoot ?? null;
  const scopedConfig = serverConfigForCwd(current, workspaceRoot);
  const resolution = resolveRoomDefaultModelSelectionResult({
    settings: current.settings,
    providers: current.providers,
    projectId,
    project,
    ...(workspaceRoot === null ? {} : { workspaceRoot }),
    now: options.now ?? Date.now(),
  });
  const defaultSelection = resolution.selection;
  const usableOptions = buildModelOptions(
    scopedConfig,
    selectedModel ?? defaultSelection,
    undefined,
    projectId,
  ).filter(
    (option) =>
      validateRoomModelSelection({
        selection: option.selection,
        settings: scopedConfig.settings,
        providers: scopedConfig.providers,
        projectId,
      }).ok,
  );
  const defaultOption =
    defaultSelection === null
      ? null
      : (usableOptions.find((option) => selectionMatches(scopedConfig, option, defaultSelection)) ??
        null);
  const foundSelected =
    selectedModel === null
      ? null
      : (usableOptions.find((option) => selectionMatches(scopedConfig, option, selectedModel)) ??
        null);
  const selectedOption = foundSelected !== null ? foundSelected : null;
  const explicitSelection =
    selectedOption === null
      ? null
      : defaultOption !== null && selectedOption.key === defaultOption.key
        ? null
        : {
            ...selectedOption.selection,
            ...(selectedModel?.options?.length ? { options: selectedModel.options } : {}),
          };
  const loading = options.workspaceScanning === true && defaultSelection === null;
  return {
    options: usableOptions,
    defaultSelection,
    defaultOption,
    selectedOption,
    explicitSelection,
    status: loading ? "loading" : "ready",
    issue: loading ? null : resolution.issue,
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
