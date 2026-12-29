// 职责：房间成员默认模型与推理等级的纯草稿逻辑：解析 reasoning/effort 选项、写回 ModelSelection.options、生成含推理等级的展示标签。
// 边界：不依赖 React 或 RPC；模型选项来自 item 637 的共享 botModelChoices 结果，展示标签复用 providerInstances 格式化。
import {
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@n9tools/client-runtime/model-traits";
import type {
  ModelCapabilities,
  ModelSelection,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ServerProvider,
  ServerSettings,
} from "@n9tools/contracts";
import {
  createModelSelection,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@n9tools/shared/model";

import { formatModelSelectionLabel } from "../../providerInstances";
import {
  findBotModelChoiceForSelection,
  type BotModelChoice,
} from "../chat/threadN9BotsPanel.logic";

export type ReasoningSelectDescriptor = Extract<
  ProviderOptionDescriptor,
  { readonly type: "select" }
>;

export function modelKeyOfSelection(selection: ModelSelection): string {
  return `${selection.instanceId}:${selection.model}`;
}

function choiceCapabilities(choice: BotModelChoice): ModelCapabilities {
  return (
    choice.capabilities ?? {
      optionDescriptors: choice.options ?? [],
    }
  );
}

function reasoningDescriptorsFor(
  choice: BotModelChoice | null | undefined,
  selection: ModelSelection | null | undefined,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (choice === null || choice === undefined) return [];
  return getProviderOptionDescriptors({
    caps: choiceCapabilities(choice),
    selections: selection?.options,
  });
}

/** The model's reasoning/effort select descriptor, with the selection applied when given. */
export function reasoningDescriptorFor(
  choice: BotModelChoice | null | undefined,
  selection?: ModelSelection | null | undefined,
): ReasoningSelectDescriptor | null {
  return (
    reasoningDescriptorsFor(choice, selection).find(
      (descriptor): descriptor is ReasoningSelectDescriptor => isReasoningSelect(descriptor),
    ) ?? null
  );
}

export function reasoningChoicesFor(
  descriptor: ReasoningSelectDescriptor,
): ReadonlyArray<ProviderOptionChoice> {
  return selectableProviderOptionChoices(descriptor);
}

/** Only an explicit option in the saved selection; null means the model's own default. */
export function explicitReasoningValueFor(
  choice: BotModelChoice | null | undefined,
  selection: ModelSelection | null | undefined,
): string | null {
  const descriptor = reasoningDescriptorFor(choice);
  if (descriptor === null || selection === null || selection === undefined) return null;
  const option = selection.options?.find((candidate) => candidate.id === descriptor.id);
  return typeof option?.value === "string" ? option.value : null;
}

export function reasoningValueFor(
  choice: BotModelChoice | null | undefined,
  selection: ModelSelection | null | undefined,
): string | null {
  const descriptor = reasoningDescriptorFor(choice, selection);
  if (descriptor === null) return null;
  const value = getProviderOptionCurrentValue(descriptor, selection);
  return typeof value === "string" ? value : null;
}

function reasoningLabelFor(
  choice: BotModelChoice | null | undefined,
  selection: ModelSelection | null | undefined,
): string | null {
  const descriptor = reasoningDescriptorFor(choice, selection);
  if (descriptor === null) return null;
  const value = reasoningValueFor(choice, selection);
  if (value === null) return null;
  return descriptor.options.find((option) => option.id === value)?.label ?? value;
}

/** Replaces only the reasoning option, preserving any other saved model options. */
export function withReasoningValue(
  selection: ModelSelection,
  choice: BotModelChoice | null | undefined,
  value: string,
): ModelSelection {
  const descriptor = reasoningDescriptorFor(choice);
  if (descriptor === null) return selection;
  const next: Array<ProviderOptionSelection> = [];
  let replaced = false;
  for (const option of selection.options ?? []) {
    if (option.id === descriptor.id) {
      next.push({ id: descriptor.id, value });
      replaced = true;
    } else {
      next.push(option);
    }
  }
  if (!replaced) next.push({ id: descriptor.id, value });
  return createModelSelection(selection.instanceId, selection.model, next);
}

export function modelSelectionForDraft(input: {
  readonly modelKey: string;
  readonly reasoningValue: string | null;
  readonly choices: ReadonlyArray<BotModelChoice>;
  readonly savedOverride: ModelSelection | null;
}): ModelSelection | null {
  if (input.modelKey === "inherit") return null;
  const choice = input.choices.find((candidate) => candidate.key === input.modelKey) ?? null;
  if (choice === null) {
    return input.savedOverride !== null &&
      modelKeyOfSelection(input.savedOverride) === input.modelKey
      ? input.savedOverride
      : null;
  }
  const savedChoice =
    input.savedOverride === null
      ? null
      : findBotModelChoiceForSelection(input.choices, input.savedOverride, {
          requireInstance: true,
        });
  const initial =
    savedChoice !== null && savedChoice.key === choice.key ? input.savedOverride : null;
  const base = createModelSelection(choice.instanceId, choice.model, initial?.options);
  return input.reasoningValue === null
    ? base
    : withReasoningValue(base, choice, input.reasoningValue);
}

/** Instance name + model + instance ID, plus the resolved reasoning level when the model offers one. */
export function modelSelectionLabelWithReasoning(
  selection: ModelSelection,
  choices: ReadonlyArray<BotModelChoice>,
  providers: ReadonlyArray<ServerProvider>,
  settings?: Pick<ServerSettings, "providerInstances">,
): string {
  const base = formatModelSelectionLabel(selection, providers, settings);
  const choice = findBotModelChoiceForSelection(choices, selection, { requireInstance: true });
  const reasoning = reasoningLabelFor(choice, selection);
  return reasoning === null ? base : `${base} · ${reasoning}`;
}
