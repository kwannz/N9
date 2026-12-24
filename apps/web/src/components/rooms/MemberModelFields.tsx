// 职责：AddMemberDialog 与 MemberInstanceEditor 共用的成员默认模型与推理等级字段，复用 item 637 的模型选项过滤。
// 边界：纯受控字段；不读数据库或直接发 RPC，模型别名/选项由服务端规范化。
import { createModelSelection } from "@n9tools/shared/model";
import type { ModelSelection, ServerProvider, ServerSettings } from "@n9tools/contracts";
import { msg, T, useMessages } from "gt-react";

import { formatModelSelectionLabel } from "../../providerInstances";
import {
  findBotModelChoiceForSelection,
  type BotModelChoice,
} from "../chat/threadN9BotsPanel.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  explicitReasoningValueFor,
  modelKeyOfSelection,
  modelSelectionLabelWithReasoning,
  reasoningChoicesFor,
  reasoningDescriptorFor,
  reasoningValueFor,
} from "./memberModelDraft";

export interface MemberModelFieldsProps {
  readonly choices: ReadonlyArray<BotModelChoice>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly inheritModel: ModelSelection | null;
  readonly inheritLabel: string;
  readonly modelKey: string;
  readonly reasoningValue: string | null;
  readonly savedOverride: ModelSelection | null;
  readonly disabled: boolean;
  readonly onChange: (next: {
    readonly modelKey: string;
    readonly reasoningValue: string | null;
  }) => void;
}

export function MemberModelFields(props: MemberModelFieldsProps) {
  const m = useMessages();
  const inheritModelLabel =
    props.inheritModel === null
      ? props.inheritLabel
      : `${props.inheritLabel} · ${modelSelectionLabelWithReasoning(
          props.inheritModel,
          props.choices,
          props.providers,
          props.settings,
        )}`;
  const selectedChoice = props.choices.find((choice) => choice.key === props.modelKey) ?? null;
  const savedChoice =
    props.savedOverride === null
      ? null
      : findBotModelChoiceForSelection(props.choices, props.savedOverride, {
          requireInstance: true,
        });
  const savedChoiceMatchesSelected =
    savedChoice !== null && selectedChoice !== null && savedChoice.key === selectedChoice.key;
  const savedModelKey =
    props.savedOverride === null ? null : modelKeyOfSelection(props.savedOverride);
  const unavailableSaved =
    props.savedOverride !== null &&
    props.modelKey !== "inherit" &&
    selectedChoice === null &&
    props.modelKey === savedModelKey
      ? `${formatModelSelectionLabel(props.savedOverride, props.providers, props.settings)} (${m(msg("Currently unavailable"))})`
      : null;
  const savedReasoningValue =
    props.savedOverride === null || savedChoice === null
      ? null
      : explicitReasoningValueFor(savedChoice, props.savedOverride);
  const selectedLabel =
    props.modelKey === "inherit"
      ? inheritModelLabel
      : (selectedChoice?.label ?? unavailableSaved ?? inheritModelLabel);
  const descriptor = selectedChoice === null ? null : reasoningDescriptorFor(selectedChoice);
  const reasoningOptions = descriptor === null ? [] : reasoningChoicesFor(descriptor);
  const baseSelection =
    selectedChoice === null
      ? null
      : createModelSelection(
          selectedChoice.instanceId,
          selectedChoice.model,
          savedChoiceMatchesSelected ? props.savedOverride?.options : undefined,
        );
  const reasoningValue =
    props.reasoningValue ??
    (selectedChoice === null ? null : reasoningValueFor(selectedChoice, baseSelection));
  const visibleReasoningOptions =
    reasoningValue !== null && !reasoningOptions.some((option) => option.id === reasoningValue)
      ? [...reasoningOptions, { id: reasoningValue, label: reasoningValue }]
      : reasoningOptions;
  const showReasoning =
    props.modelKey !== "inherit" && descriptor !== null && visibleReasoningOptions.length > 0;

  return (
    <>
      <div className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Default model</T>
        </span>
        <Select
          value={props.modelKey}
          disabled={props.disabled}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            const selectingSaved =
              value === savedModelKey || (savedChoice !== null && value === savedChoice.key);
            props.onChange({
              modelKey: value,
              reasoningValue: selectingSaved ? savedReasoningValue : null,
            });
          }}
        >
          <SelectTrigger aria-label={m(msg("Default model"))}>
            <SelectValue>{selectedLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="inherit">{inheritModelLabel}</SelectItem>
            {unavailableSaved === null || props.modelKey !== savedModelKey ? null : (
              <SelectItem value={props.modelKey}>{unavailableSaved}</SelectItem>
            )}
            {props.choices.map((choice) => (
              <SelectItem key={choice.key} value={choice.key}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {!showReasoning || descriptor === null ? null : (
        <div className="flex flex-col gap-1.5 text-sm" data-member-reasoning>
          <span className="font-medium">
            <T>Reasoning level</T>
          </span>
          <Select
            value={reasoningValue ?? visibleReasoningOptions[0]!.id}
            disabled={props.disabled}
            onValueChange={(value) => {
              if (typeof value === "string") {
                props.onChange({ modelKey: props.modelKey, reasoningValue: value });
              }
            }}
          >
            <SelectTrigger aria-label={m(msg("Reasoning level"))}>
              <SelectValue>
                {visibleReasoningOptions.find((option) => option.id === reasoningValue)?.label ??
                  descriptor.label}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {visibleReasoningOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      )}
    </>
  );
}
