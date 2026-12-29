// 职责：Bot 创建与模板编辑共用的字段表单；模型与权限选项来自现有 provider/模型与策略来源。
// 边界：Allowed tools、Skills 不渲染，但草稿中保留原值；支持模型推理等级与头像配置。
import type {
  EnvironmentId,
  ManagedPolicySummary,
  ModelSelection,
  RuntimeMode,
  ServerProvider,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import type { MessageResolver } from "../../i18n/messages";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import {
  providerInstanceModels,
  resolveProviderInstanceDisplayName,
} from "@n9tools/shared/modelOptions";
import { providerModelMatchesModelName } from "@n9tools/shared/model";
import {
  botModelChoices,
  findBotModelChoiceForSelection,
  type BotModelChoice,
} from "../chat/threadN9BotsPanel.logic";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  botRuntimeModeChoices,
  defaultBotModelKey,
  modelKeyOf,
  resolveBotSpecModel,
  type BotSpecDraft,
} from "./botSpecDraft";
import { reasoningChoicesFor, reasoningDescriptorFor, reasoningValueFor } from "./memberModelDraft";

function unavailableModelLabelFor(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  messages: MessageResolver,
): string {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined) {
    return `${selection.model} · ${selection.instanceId} (${messages(msg("Currently unavailable"))})`;
  }
  const model = providerInstanceModels(provider).find((candidate) =>
    providerModelMatchesModelName(candidate, selection.model),
  );
  return `${resolveProviderInstanceDisplayName(provider)} · ${model?.name ?? selection.model} (${selection.instanceId}) (${messages(msg("Currently unavailable"))})`;
}

export function useBotSpecOptions(environmentId: EnvironmentId) {
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const modelChoices =
    providers.length > 0
      ? botModelChoices(providers, settings, {
          projectId: null,
          includeProjectEnabledInstances: true,
        })
      : botModelChoices(providerInstanceEntriesFor(providers, settings, null));
  const defaultModelKey = defaultBotModelKey(providers, settings, modelChoices);
  const managedPolicy = useManagedPolicy(environmentId);
  return { providers, modelChoices, defaultModelKey, managedPolicy };
}

export function BotSpecFields(props: {
  readonly draft: BotSpecDraft;
  readonly onDraftChange: (next: BotSpecDraft) => void;
  readonly modelChoices: ReadonlyArray<BotModelChoice>;
  readonly defaultModelKey: string;
  readonly initialModel?: ModelSelection | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly disabled: boolean;
  readonly showChangeNote?: boolean | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const initialModel = props.initialModel ?? null;
  const initialModelKey = initialModel === null ? null : modelKeyOf(initialModel);
  const initialModelUnavailable =
    initialModelKey !== null &&
    findBotModelChoiceForSelection(props.modelChoices, initialModel, {
      requireInstance: true,
    }) === null;
  const showNoModelEmptyState = props.modelChoices.length === 0 && initialModel === null;
  const resolvedModel = resolveBotSpecModel(props.draft, props.modelChoices, {
    initialModel,
    defaultModelKey: props.defaultModelKey,
  });
  const selectedChoice =
    props.modelChoices.find((choice) => choice.key === resolvedModel.key) ?? null;
  const reasoningDescriptor =
    selectedChoice === null ? null : reasoningDescriptorFor(selectedChoice);
  const reasoningOptions =
    reasoningDescriptor === null ? [] : reasoningChoicesFor(reasoningDescriptor);
  const resolvedReasoningValue =
    props.draft.reasoningValue ??
    (selectedChoice === null ? null : reasoningValueFor(selectedChoice, resolvedModel.selection));
  const visibleReasoningOptions =
    resolvedReasoningValue !== null &&
    !reasoningOptions.some((option) => option.id === resolvedReasoningValue)
      ? [...reasoningOptions, { id: resolvedReasoningValue, label: resolvedReasoningValue }]
      : reasoningOptions;
  const showReasoning = reasoningDescriptor !== null && visibleReasoningOptions.length > 0;
  const runtimeChoices = botRuntimeModeChoices({
    providers: props.providers,
    selection: resolvedModel.selection,
    managedPolicy: props.managedPolicy,
    resolve: messages,
  });
  const selectedRuntimeChoice = runtimeChoices.find(
    (choice) => choice.mode === props.draft.runtimeModeLimit,
  );
  const unavailableModelLabel =
    initialModelUnavailable && initialModel !== null && initialModelKey !== null
      ? unavailableModelLabelFor(initialModel, props.providers, messages)
      : null;
  const displayedModelLabel =
    selectedChoice?.label ??
    unavailableModelLabel ??
    (initialModel === null
      ? messages(msg("No model available"))
      : `${initialModel.model} · ${initialModel.instanceId}`);
  const keepingUnavailableInitialModel =
    initialModelUnavailable && resolvedModel.key === initialModelKey;

  const update = (patch: Partial<BotSpecDraft>) =>
    props.onDraftChange({ ...props.draft, ...patch });

  return (
    <>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Name</T>
        </span>
        <Input
          value={props.draft.name}
          disabled={props.disabled}
          onChange={(event) => update({ name: event.currentTarget.value })}
        />
      </label>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Persona</T>
        </span>
        <Textarea
          rows={3}
          value={props.draft.persona}
          disabled={props.disabled}
          placeholder={gt`Optional: describe this Bot's role and style`}
          onChange={(event) => update({ persona: event.currentTarget.value })}
        />
      </label>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Default model</T>
        </span>
        {showNoModelEmptyState ? (
          <p className="text-muted-foreground text-xs">
            <span>
              <T>No model available</T>
            </span>{" "}
            <Link
              to="/settings/providers"
              onClick={() => props.onNavigate?.()}
              className="text-primary hover:underline"
            >
              <T>Manage providers</T>
            </Link>
          </p>
        ) : (
          <>
            <Select
              value={resolvedModel.key}
              disabled={props.disabled}
              onValueChange={(value) => update({ modelKey: String(value), reasoningValue: null })}
            >
              <SelectTrigger aria-label={gt`Default model`}>
                <SelectValue>{displayedModelLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {unavailableModelLabel === null || initialModel === null ? null : (
                  <SelectItem value={modelKeyOf(initialModel)}>{unavailableModelLabel}</SelectItem>
                )}
                {props.modelChoices.map((choice) => (
                  <SelectItem key={choice.key} value={choice.key}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {keepingUnavailableInitialModel ? (
              <p className="text-muted-foreground text-xs">
                <T>
                  This model is unavailable right now. Saving keeps it unless you pick another
                  model.
                </T>
              </p>
            ) : null}
          </>
        )}
      </label>
      {!showReasoning || reasoningDescriptor === null ? null : (
        <label className="flex flex-col gap-1.5 text-sm" data-bot-spec-reasoning>
          <span className="font-medium">
            <T>Reasoning level</T>
          </span>
          <Select
            value={resolvedReasoningValue ?? visibleReasoningOptions[0]!.id}
            disabled={props.disabled}
            onValueChange={(value) => {
              if (typeof value === "string") update({ reasoningValue: value });
            }}
          >
            <SelectTrigger aria-label={gt`Reasoning level`}>
              <SelectValue>
                {visibleReasoningOptions.find((option) => option.id === resolvedReasoningValue)
                  ?.label ?? reasoningDescriptor.label}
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
        </label>
      )}
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Default permissions</T>
        </span>
        <Select
          value={props.draft.runtimeModeLimit}
          disabled={props.disabled}
          onValueChange={(value) => {
            if (runtimeModeOptions.includes(value as RuntimeMode)) {
              update({ runtimeModeLimit: value as RuntimeMode });
            }
          }}
        >
          <SelectTrigger aria-label={gt`Default permissions`}>
            <SelectValue>
              {selectedRuntimeChoice?.label ??
                messages(runtimeModeConfig[props.draft.runtimeModeLimit].label)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {runtimeChoices.map((choice) => (
              <SelectItem
                key={choice.mode}
                value={choice.mode}
                disabled={choice.disabledReason !== undefined}
              >
                <span className="flex min-w-0 flex-col">
                  <span>{choice.label}</span>
                  {choice.disabledReason === undefined ? null : (
                    <span className="text-muted-foreground text-xs">{choice.disabledReason}</span>
                  )}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {selectedRuntimeChoice === undefined ? null : (
          <p className="text-muted-foreground text-xs">
            {selectedRuntimeChoice.disabledReason ?? selectedRuntimeChoice.description}
          </p>
        )}
      </label>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Allow MCP tools</T>
        </span>
        <Select
          value={props.draft.allowMcp ? "allowed" : "blocked"}
          disabled={props.disabled}
          onValueChange={(value) => update({ allowMcp: value === "allowed" })}
        >
          <SelectTrigger aria-label={gt`Allow MCP tools`}>
            <SelectValue>{props.draft.allowMcp ? <T>Allowed</T> : <T>Blocked</T>}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="allowed">
              <T>Allowed</T>
            </SelectItem>
            <SelectItem value="blocked">
              <T>Blocked</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      </label>
      <Button
        type="button"
        variant="ghost"
        size="compact"
        disabled={props.disabled}
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen(!advancedOpen)}
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={
            advancedOpen ? "size-3 rotate-90 transition-transform" : "size-3 transition-transform"
          }
        />
        <T>More options</T>
      </Button>
      {advancedOpen ? (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Avatar</T>
            </span>
            <Input
              value={props.draft.avatar ?? props.draft.hidden.avatar ?? ""}
              disabled={props.disabled}
              placeholder={gt`Optional: emoji or image URL`}
              onChange={(event) => update({ avatar: event.currentTarget.value })}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>System prompt</T>
            </span>
            <Textarea
              rows={3}
              value={props.draft.systemPrompt}
              disabled={props.disabled}
              onChange={(event) => update({ systemPrompt: event.currentTarget.value })}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Specialty</T>
            </span>
            <Input
              value={props.draft.specialty}
              disabled={props.disabled}
              onChange={(event) => update({ specialty: event.currentTarget.value })}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Seed notes</T>
            </span>
            <Textarea
              rows={3}
              value={props.draft.seedNotes}
              disabled={props.disabled}
              onChange={(event) => update({ seedNotes: event.currentTarget.value })}
            />
          </label>
          {props.showChangeNote === true ? (
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Change note</T>
              </span>
              <Input
                value={props.draft.changeNote}
                disabled={props.disabled}
                onChange={(event) => update({ changeNote: event.currentTarget.value })}
              />
            </label>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
