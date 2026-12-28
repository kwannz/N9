// 职责：Bot 创建与模板编辑共用的纯草稿逻辑：默认值、模型选择与运行时模式选项推导。
// 边界：不依赖 React 或 RPC；只处理纯数据。
import type {
  BotSkillRef,
  BotTemplate,
  BotTemplateSpec,
  ManagedPolicySummary,
  ModelSelection,
  RuntimeMode,
  ServerProvider,
  ServerSettings,
} from "@n9tools/contracts";
import { createModelSelection } from "@n9tools/shared/model";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import {
  botModelChoiceMatchesModel,
  findBotModelChoiceForSelection,
  type BotModelChoice,
} from "../chat/threadN9BotsPanel.logic";
import { resolveRuntimeModeOptions, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { withReasoningValue } from "./memberModelDraft";

export interface BotSpecHiddenFields {
  readonly avatar: BotTemplateSpec["avatar"];
  readonly allowedTools: BotTemplateSpec["allowedTools"];
  readonly skills: ReadonlyArray<BotSkillRef>;
}

export interface BotSpecDraft {
  readonly name: string;
  readonly persona: string;
  readonly modelKey: string;
  readonly reasoningValue?: string | null | undefined;
  readonly runtimeModeLimit: RuntimeMode;
  readonly allowMcp: boolean;
  readonly avatar?: string | undefined;
  readonly systemPrompt: string;
  readonly specialty: string;
  readonly seedNotes: string;
  readonly changeNote: string;
  readonly hidden: BotSpecHiddenFields;
}

export interface BotRuntimeModeChoice {
  readonly mode: RuntimeMode;
  readonly label: string;
  readonly description: string;
  readonly disabledReason?: string | undefined;
}

export function modelKeyOf(selection: ModelSelection): string {
  return `${selection.instanceId}:${selection.model}`;
}

export function emptyBotSpecDraft(): BotSpecDraft {
  return {
    name: "",
    persona: "",
    modelKey: "",
    reasoningValue: null,
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    avatar: "",
    systemPrompt: "",
    specialty: "",
    seedNotes: "",
    changeNote: "",
    hidden: { avatar: null, allowedTools: null, skills: [] },
  };
}

export function botSpecDraftFromTemplate(
  template: Pick<BotTemplate, "name" | "spec">,
): BotSpecDraft {
  return {
    name: template.name,
    persona: template.spec.persona,
    modelKey: modelKeyOf(template.spec.defaultModel),
    reasoningValue: null,
    runtimeModeLimit: template.spec.runtimeModeLimit,
    allowMcp: template.spec.allowMcp,
    avatar: template.spec.avatar ?? "",
    systemPrompt: template.spec.systemPrompt ?? "",
    specialty: template.spec.specialty ?? "",
    seedNotes: template.spec.seedNotes.join("\n"),
    changeNote: "",
    hidden: {
      avatar: template.spec.avatar,
      allowedTools: template.spec.allowedTools,
      skills: template.spec.skills,
    },
  };
}

export function defaultBotModelKey(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  choices: ReadonlyArray<BotModelChoice>,
): string {
  if (choices.length === 0) return "";
  const projectDefault = resolveProjectSettings(settings, null).settings.defaultModelSelection;
  const resolvedDefault = resolveProjectDefaultProviderModelSelection(providers, settings, null);
  for (const candidate of [projectDefault, resolvedDefault]) {
    if (candidate === null || candidate === undefined) continue;
    const choice = findBotModelChoiceForSelection(choices, candidate, {
      requireInstance: true,
    });
    if (choice !== null) return choice.key;
  }
  return choices[0]!.key;
}

export function resolveBotSpecModel(
  draft: BotSpecDraft,
  choices: ReadonlyArray<BotModelChoice>,
  options: {
    readonly initialModel?: ModelSelection | null;
    readonly defaultModelKey?: string;
  } = {},
): { readonly key: string; readonly selection: ModelSelection | null } {
  const initialModel = options.initialModel ?? null;
  const defaultKey = options.defaultModelKey ?? choices[0]?.key ?? "";
  const initialKey = initialModel === null ? null : modelKeyOf(initialModel);
  const initialChoice =
    initialModel === null
      ? null
      : findBotModelChoiceForSelection(choices, initialModel, { requireInstance: true });
  let key = draft.modelKey;
  if (key === "") key = initialKey ?? defaultKey;
  const choice = findChoiceByKey(choices, key);
  if (choice !== null) {
    const base = createModelSelection(
      choice.instanceId,
      choice.model,
      initialChoice !== null && initialChoice.key === choice.key
        ? initialModel?.options
        : undefined,
    );
    const reasoningValue = draft.reasoningValue ?? null;
    return {
      key: choice.key,
      selection: reasoningValue === null ? base : withReasoningValue(base, choice, reasoningValue),
    };
  }
  if (initialModel !== null && key === initialKey) {
    return { key, selection: initialModel };
  }
  const fallback = choices.find((candidate) => candidate.key === defaultKey);
  return {
    key: fallback?.key ?? key,
    selection:
      fallback === undefined ? null : { instanceId: fallback.instanceId, model: fallback.model },
  };
}

function findChoiceByKey(
  choices: ReadonlyArray<BotModelChoice>,
  key: string,
): BotModelChoice | null {
  const direct = choices.find((candidate) => candidate.key === key);
  if (direct !== undefined) return direct;
  for (const choice of choices) {
    const prefix = `${choice.instanceId}:`;
    if (key.startsWith(prefix) && botModelChoiceMatchesModel(choice, key.slice(prefix.length))) {
      return choice;
    }
  }
  return null;
}

export function buildBotSpec(draft: BotSpecDraft, model: ModelSelection): BotTemplateSpec {
  const hidden = draft.hidden;
  const resolvedAvatar =
    draft.avatar === undefined
      ? hidden.avatar
      : draft.avatar.trim().length > 0
        ? draft.avatar.trim()
        : hidden.avatar === undefined
          ? undefined
          : null;
  return {
    persona: draft.persona.trim(),
    defaultModel: model,
    runtimeModeLimit: draft.runtimeModeLimit,
    ...(resolvedAvatar !== undefined ? { avatar: resolvedAvatar } : {}),
    systemPrompt: draft.systemPrompt.trim().length > 0 ? draft.systemPrompt : null,
    specialty: draft.specialty.trim().length > 0 ? draft.specialty.trim() : null,
    allowMcp: draft.allowMcp,
    ...(hidden.allowedTools !== undefined ? { allowedTools: hidden.allowedTools } : {}),
    skills: [...hidden.skills],
    seedNotes: draft.seedNotes
      .split("\n")
      .map((note) => note.trim())
      .filter((note) => note.length > 0),
  };
}

export function botRuntimeModeChoices(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly selection: ModelSelection | null;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<BotRuntimeModeChoice> {
  const resolve = input.resolve ?? m;
  const supportedRuntimeModes = input.providers.find(
    (provider) => provider.instanceId === input.selection?.instanceId,
  )?.supportedRuntimeModes;
  const options = resolveRuntimeModeOptions(runtimeModeOptions, input.managedPolicy, resolve);
  return options.map((option) => {
    if (
      supportedRuntimeModes === undefined ||
      supportedRuntimeModes.length === 0 ||
      supportedRuntimeModes.includes(option.mode)
    ) {
      return option;
    }
    return {
      ...option,
      disabledReason:
        option.disabledReason ?? resolve(msg("This provider does not support this mode.")),
    };
  });
}
