// 职责：BotTemplate 新建/编辑对话框；编辑时以 expectedHeadVersion 自动递增版本。
// 边界：只调用 botTemplates.create / botTemplates.update；不包含 admin 或房间权限字段。
import type {
  BotTemplate,
  BotTemplateSpec,
  EnvironmentId,
  ModelSelection,
  RuntimeMode,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useAtomCommand } from "../../state/use-atom-command";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { botModelChoices } from "../chat/threadN9BotsPanel.logic";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

function modelKeyOf(selection: ModelSelection): string {
  return `${selection.instanceId}:${selection.model}`;
}

function initialModelKey(
  selection: ModelSelection | null,
  choices: ReadonlyArray<{ readonly key: string }>,
): string {
  if (selection !== null) return modelKeyOf(selection);
  return choices[0]?.key ?? "";
}

export function BotTemplateEditorDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly template: BotTemplate | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentSettings(props.environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const modelChoices = botModelChoices(providerInstanceEntriesFor(providers, settings, null));
  const initialModel = props.template?.spec.defaultModel ?? null;
  const selectedModelKey = initialModelKey(initialModel, modelChoices);
  const [name, setName] = useState(props.template?.name ?? "");
  const [persona, setPersona] = useState(props.template?.spec.persona ?? "");
  const [modelKey, setModelKey] = useState(selectedModelKey);
  const [runtimeModeLimit, setRuntimeModeLimit] = useState<RuntimeMode>(
    props.template?.spec.runtimeModeLimit ?? "approval-required",
  );
  const [allowMcp, setAllowMcp] = useState(props.template?.spec.allowMcp ?? true);
  const [systemPrompt, setSystemPrompt] = useState(props.template?.spec.systemPrompt ?? "");
  const [specialty, setSpecialty] = useState(props.template?.spec.specialty ?? "");
  const [avatar, setAvatar] = useState(props.template?.spec.avatar ?? "");
  const [allowedTools, setAllowedTools] = useState(
    (props.template?.spec.allowedTools ?? []).join(", "),
  );
  const [seedNotes, setSeedNotes] = useState((props.template?.spec.seedNotes ?? []).join("\n"));
  const [changeNote, setChangeNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const createTemplate = useAtomCommand(botTemplateEnvironment.create, { reportFailure: false });
  const updateTemplate = useAtomCommand(botTemplateEnvironment.update, { reportFailure: false });

  const selectedChoice = modelChoices.find((choice) => choice.key === modelKey) ?? null;
  const selectedModel: ModelSelection | null =
    selectedChoice === null
      ? initialModel
      : { instanceId: selectedChoice.instanceId, model: selectedChoice.model };
  const valid = name.trim().length > 0 && selectedModel !== null && !submitting;

  const submit = async () => {
    if (!valid || selectedModel === null) return;
    setSubmitting(true);
    setError(null);
    const spec: BotTemplateSpec = {
      persona: persona.trim(),
      defaultModel: selectedModel,
      runtimeModeLimit,
      avatar: avatar.trim().length > 0 ? avatar.trim() : null,
      systemPrompt: systemPrompt.trim().length > 0 ? systemPrompt : null,
      specialty: specialty.trim().length > 0 ? specialty.trim() : null,
      allowMcp,
      allowedTools: allowedTools
        .split(",")
        .map((tool) => tool.trim())
        .filter((tool) => tool.length > 0),
      skills: props.template?.spec.skills ?? [],
      seedNotes: seedNotes
        .split("\n")
        .map((note) => note.trim())
        .filter((note) => note.length > 0),
    };
    const note = changeNote.trim();
    const result =
      props.template === null
        ? await createTemplate({
            environmentId: props.environmentId,
            input: {
              name: name.trim(),
              spec,
              ...(note.length > 0 ? { changeNote: note } : {}),
            },
          })
        : await updateTemplate({
            environmentId: props.environmentId,
            input: {
              templateId: props.template.templateId,
              expectedHeadVersion: props.template.headVersion,
              name: name.trim(),
              spec,
              ...(note.length > 0 ? { changeNote: note } : {}),
            },
          });
    setSubmitting(false);
    setError(roomCommandFailure(result));
    if (result._tag === "Success") props.onClose();
  };

  const displayedModelKey =
    modelKey !== "" ? modelKey : initialModel === null ? "" : modelKeyOf(initialModel);
  const selectedChoiceForDisplay =
    modelChoices.find((choice) => choice.key === displayedModelKey) ?? null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.template === null ? <T>New template</T> : <T>Edit template</T>}
            </DialogTitle>
            <DialogDescription>
              <T>
                Templates are reusable bot definitions. Rooms instantiate them as isolated member
                instances pinned to a version.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Name</T>
              </span>
              <Input
                value={name}
                disabled={submitting}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Persona</T>
              </span>
              <Textarea
                rows={3}
                value={persona}
                disabled={submitting}
                onChange={(event) => setPersona(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Default model</T>
              </span>
              <Select
                value={displayedModelKey}
                disabled={submitting}
                onValueChange={(value) => setModelKey(String(value))}
              >
                <SelectTrigger aria-label={gt`Default model`}>
                  <SelectValue>
                    {selectedChoiceForDisplay?.label ??
                      (initialModel === null
                        ? m(msg("No model available"))
                        : `${initialModel.model} · ${initialModel.instanceId}`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {initialModel !== null &&
                  !modelChoices.some((choice) => choice.key === modelKeyOf(initialModel)) ? (
                    <SelectItem value={modelKeyOf(initialModel)}>
                      {`${initialModel.model} · ${initialModel.instanceId}`}
                    </SelectItem>
                  ) : null}
                  {modelChoices.map((choice) => (
                    <SelectItem key={choice.key} value={choice.key}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Runtime mode limit</T>
              </span>
              <Select
                value={runtimeModeLimit}
                disabled={submitting}
                onValueChange={(value) => {
                  if (runtimeModeOptions.includes(value as RuntimeMode)) {
                    setRuntimeModeLimit(value as RuntimeMode);
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Runtime mode limit`}>
                  <SelectValue>{m(runtimeModeConfig[runtimeModeLimit].label)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {runtimeModeOptions.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {m(runtimeModeConfig[mode].label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Allow MCP tools</T>
              </span>
              <Select
                value={allowMcp ? "allowed" : "blocked"}
                disabled={submitting}
                onValueChange={(value) => setAllowMcp(value === "allowed")}
              >
                <SelectTrigger aria-label={gt`Allow MCP tools`}>
                  <SelectValue>{allowMcp ? <T>Allowed</T> : <T>Blocked</T>}</SelectValue>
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
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>System prompt</T>
              </span>
              <Textarea
                rows={3}
                value={systemPrompt}
                disabled={submitting}
                onChange={(event) => setSystemPrompt(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Specialty</T>
              </span>
              <Input
                value={specialty}
                disabled={submitting}
                onChange={(event) => setSpecialty(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Avatar</T>
              </span>
              <Input
                value={avatar}
                disabled={submitting}
                onChange={(event) => setAvatar(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Allowed tools</T>
              </span>
              <Input
                value={allowedTools}
                disabled={submitting}
                onChange={(event) => setAllowedTools(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Seed notes</T>
              </span>
              <Textarea
                rows={3}
                value={seedNotes}
                disabled={submitting}
                onChange={(event) => setSeedNotes(event.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Change note</T>
              </span>
              <Input
                value={changeNote}
                disabled={submitting}
                onChange={(event) => setChangeNote(event.currentTarget.value)}
              />
            </label>
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={submitting} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid}>
              <T>Save template</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
