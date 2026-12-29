// 职责：拉成员对话框：从 BotTemplate 列表选择未软删模板、版本、实例显示名、运行模式上限、MCP 开关与目录授权子集，或加入已有 Bot。
// 边界：调用 rooms.instantiateMember 创建房间自有成员，或调用 rooms.addBotMember 加入独立生命周期的 Bot。
// 不变量：表单主体在任意内容高度下由有界 DialogPanel/ScrollArea 滚动，错误提示与底部按钮永不被裁切。
import {
  memberFolderAccessIncludesProject,
  roomProjectBinding,
  type EnvironmentId,
  type MemberFolderAccess,
  type ModelSelection,
  type ProjectId,
  type RoomMemberOverrides,
  type RoomSummary,
  type RuntimeMode,
} from "@n9tools/contracts";
import { activeBotTemplates } from "@n9tools/client-runtime/state/bot-templates";
import { activeBots } from "@n9tools/client-runtime/state/bots";
import { roomMountedFolders } from "@n9tools/client-runtime/state/rooms";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { botModelChoices } from "../chat/threadN9BotsPanel.logic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { MemberFolderAccessFields } from "./MemberFolderAccessFields";
import { MemberModelFields } from "./MemberModelFields";
import { modelSelectionForDraft, modelSelectionLabelWithReasoning } from "./memberModelDraft";
import { botEnvironment, botTemplateEnvironment, roomEnvironment } from "./roomAtoms";
import { roomCommandFailureLocalized } from "./roomCommandResult";

interface AddMemberFormState {
  readonly templateId: string;
  readonly version: string;
  readonly displayName: string;
  readonly runtimeModeLimit: RuntimeMode | "inherit";
  readonly allowMcp: boolean | "inherit";
  readonly folderAccess: MemberFolderAccess;
  readonly modelKey: string;
  readonly reasoningValue: string | null;
  readonly botModelKey: string;
  readonly botReasoningValue: string | null;
  readonly submitting: boolean;
  readonly error: string | null;
}

function parseVersionNumber(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const EMPTY_FORM: AddMemberFormState = {
  templateId: "",
  version: "",
  displayName: "",
  runtimeModeLimit: "inherit",
  allowMcp: "inherit",
  folderAccess: { kind: "all_mounted" },
  modelKey: "inherit",
  reasoningValue: null,
  botModelKey: "inherit",
  botReasoningValue: null,
  submitting: false,
  error: null,
};

function normalizeFolderAccess(
  folderAccess: MemberFolderAccess,
  boundProjectId: ProjectId | null,
): MemberFolderAccess {
  return boundProjectId !== null && !memberFolderAccessIncludesProject(folderAccess, boundProjectId)
    ? { kind: "all_mounted" }
    : folderAccess;
}

export function AddMemberDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly room: RoomSummary;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const settings = useEnvironmentSettings(props.environmentId);
  const rawModelProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const instantiateMember = useAtomCommand(roomEnvironment.instantiateMember, {
    reportFailure: false,
  });
  const canInstantiate = useAtomValue(
    roomEnvironment.instantiateMember.permissionAtom(props.environmentId),
  );
  const botsQuery = useEnvironmentQuery(
    botEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const addBotMember = useAtomCommand(roomEnvironment.addBotMember, {
    reportFailure: false,
  });
  const canAddBot = useAtomValue(roomEnvironment.addBotMember.permissionAtom(props.environmentId));
  const boundProjectId =
    roomProjectBinding(props.room.room) === "project" ? props.room.room.projectId : null;
  const boundProjectWorkspaceRoot =
    boundProjectId === null
      ? undefined
      : snapshot?.projects.find((project) => project.id === boundProjectId)?.workspaceRoot;
  const modelProviders = withWorkspaceProviderModels(rawModelProviders, boundProjectWorkspaceRoot);
  const modelChoices = botModelChoices(modelProviders, settings, {
    projectId: boundProjectId,
    includeProjectEnabledInstances: true,
  });
  const [joinBotId, setJoinBotId] = useState("");
  const activeBotList = activeBots(botsQuery.data?.bots ?? []);
  const selectedJoinBot = activeBotList.find((bot) => bot.botId === joinBotId) ?? null;
  const joinBotBaseline: ModelSelection | null =
    selectedJoinBot === null
      ? null
      : selectedJoinBot.overrides?.defaultModel?.mode === "override"
        ? selectedJoinBot.overrides.defaultModel.value
        : selectedJoinBot.baseline.defaultModel;

  const submitJoinBot = async () => {
    if (selectedJoinBot === null || submitting) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null });
    const selection = modelSelectionForDraft({
      modelKey: botModelKey,
      reasoningValue: botReasoningValue,
      choices: modelChoices,
      savedOverride: null,
    });
    const overrides: RoomMemberOverrides =
      selection === null ? {} : { defaultModel: { mode: "override" as const, value: selection } };
    const result = await addBotMember({
      environmentId: props.environmentId,
      input: {
        roomId: props.room.room.id,
        botId: selectedJoinBot.botId as import("@n9tools/contracts").BotId,
        ...(displayName.trim().length > 0 ? { displayName: displayName.trim() } : {}),
        folderAccess: normalizeFolderAccess(folderAccess, boundProjectId),
        ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      },
    });
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailureLocalized(result, m);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure });
      return;
    }
    resetForm();
    props.onOpenChange(false);
  };

  const scopeKey = `${props.environmentId}\u0000${props.room.room.id}\u0000${props.open ? "open" : "closed"}`;
  const [storedForm, setStoredForm] = useState<{
    readonly scope: string;
    readonly form: AddMemberFormState;
  }>(() => ({ scope: scopeKey, form: EMPTY_FORM }));
  const form = storedForm.scope === scopeKey ? storedForm.form : EMPTY_FORM;
  const updateForm = (patch: Partial<AddMemberFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : EMPTY_FORM;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const resetForm = () => setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
  const activeScopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- guards late instantiate callbacks after the dialog closes or switches environment
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores async command results after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeTemplates = activeBotTemplates(templatesQuery.data?.templates ?? []);
  const {
    templateId,
    version,
    displayName,
    runtimeModeLimit,
    allowMcp,
    folderAccess,
    modelKey,
    reasoningValue,
    botModelKey,
    botReasoningValue,
    submitting,
    error,
  } = form;
  const selectedTemplate =
    activeTemplates.find((template) => template.templateId === templateId) ?? null;
  const selectedVersion =
    selectedTemplate === null
      ? null
      : version === ""
        ? selectedTemplate.headVersion
        : parseVersionNumber(version);
  const versionQuery = useEnvironmentQuery(
    selectedTemplate === null
      ? null
      : botTemplateEnvironment.listVersions({
          environmentId: props.environmentId,
          input: { templateId: selectedTemplate.templateId },
        }),
  );
  const projectTitles = new Map(
    (snapshot?.projects ?? []).map((project) => [project.id, project.title]),
  );
  const mountOptions = roomMountedFolders(props.room.room).map((mount) => ({
    ...mount,
    title: projectTitles.get(mount.projectId) ?? m(msg("Unavailable folder")),
  }));
  const versionChoices =
    versionQuery.data === null
      ? selectedTemplate === null
        ? []
        : [{ version: selectedTemplate.headVersion }]
      : versionQuery.data.versions.toSorted((left, right) => right.version - left.version);
  const overrides: RoomMemberOverrides = {
    ...(runtimeModeLimit === "inherit"
      ? {}
      : { runtimeModeLimit: { mode: "override" as const, value: runtimeModeLimit } }),
    ...(allowMcp === "inherit" ? {} : { allowMcp: { mode: "override" as const, value: allowMcp } }),
  };
  const selectedVersionEntry =
    selectedVersion === null
      ? null
      : ((versionQuery.data?.versions.find((entry) => entry.version === selectedVersion) as
          | { readonly spec?: { readonly defaultModel?: ModelSelection } }
          | undefined) ?? null);
  const templateBaseline: ModelSelection | null =
    selectedVersionEntry?.spec?.defaultModel ?? selectedTemplate?.spec.defaultModel ?? null;
  const templateModelSelection =
    selectedTemplate === null
      ? null
      : modelSelectionForDraft({
          modelKey,
          reasoningValue,
          choices: modelChoices,
          savedOverride: null,
        });
  const templateEffectiveModel = templateModelSelection ?? templateBaseline;
  const joinBotModelSelection =
    selectedJoinBot === null
      ? null
      : modelSelectionForDraft({
          modelKey: botModelKey,
          reasoningValue: botReasoningValue,
          choices: modelChoices,
          savedOverride: null,
        });
  const joinBotEffectiveModel = joinBotModelSelection ?? joinBotBaseline;
  const valid = selectedTemplate !== null && selectedVersion !== null && !submitting;

  const resetAndClose = () => {
    if (submitting) return;
    resetForm();
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid || selectedTemplate === null || selectedVersion === null) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null });
    const submittedOverrides: RoomMemberOverrides = {
      ...overrides,
      ...(templateModelSelection === null
        ? {}
        : { defaultModel: { mode: "override" as const, value: templateModelSelection } }),
    };
    const result = await instantiateMember({
      environmentId: props.environmentId,
      input: {
        roomId: props.room.room.id,
        templateId: selectedTemplate.templateId,
        version: selectedVersion,
        copySeedNotes: true,
        ...(displayName.trim().length > 0 ? { displayName: displayName.trim() } : {}),
        folderAccess: normalizeFolderAccess(folderAccess, boundProjectId),
        ...(Object.keys(submittedOverrides).length > 0 ? { overrides: submittedOverrides } : {}),
      },
    });
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailureLocalized(result, m);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure });
      return;
    }
    resetForm();
    props.onOpenChange(false);
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && submitting) return;
        if (!open) resetForm();
        props.onOpenChange(open);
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
              <T>Add a member</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Each member is an isolated instance of a bot template, pinned to a version. Changes
                here never affect other rooms.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2 rounded-md border border-border/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-sm">
                  <T>Join existing Bot</T>
                </span>
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  disabled={!canAddBot || selectedJoinBot === null || submitting}
                  onClick={() => void submitJoinBot()}
                >
                  <T>Add Bot</T>
                </Button>
              </div>
              <Select
                value={joinBotId}
                disabled={submitting}
                onValueChange={(value) => {
                  setJoinBotId(String(value));
                  updateForm({ botModelKey: "inherit", botReasoningValue: null });
                }}
              >
                <SelectTrigger aria-label={gt`Bot`}>
                  <SelectValue>
                    {selectedJoinBot === null ? <T>Pick a Bot</T> : selectedJoinBot.name}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {activeBotList.map((bot) => (
                    <SelectItem key={bot.botId} value={bot.botId}>
                      {bot.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {selectedJoinBot === null ? null : (
                <>
                  <MemberModelFields
                    choices={modelChoices}
                    providers={modelProviders}
                    settings={settings}
                    inheritModel={joinBotBaseline}
                    inheritLabel={m(msg("Bot default"))}
                    modelKey={botModelKey}
                    reasoningValue={botReasoningValue}
                    savedOverride={null}
                    disabled={submitting}
                    onChange={(next) =>
                      updateForm({
                        botModelKey: next.modelKey,
                        botReasoningValue: next.reasoningValue,
                      })
                    }
                  />
                  {joinBotEffectiveModel === null ? null : (
                    <p className="text-muted-foreground text-xs" data-member-model-summary>
                      {modelSelectionLabelWithReasoning(
                        joinBotEffectiveModel,
                        modelChoices,
                        modelProviders,
                        settings,
                      )}
                    </p>
                  )}
                </>
              )}
              <span className="text-muted-foreground text-xs">
                <T>Existing Bots keep their own memory and standalone session.</T>
              </span>
            </div>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  <T>Template</T>
                </span>
                <Link
                  to="/bot-templates"
                  search={{ env: props.environmentId, new: "1" }}
                  onClick={() => props.onOpenChange(false)}
                  className="text-xs text-primary hover:underline"
                >
                  <T>Create a new template</T>
                </Link>
              </span>
              <Select
                value={templateId}
                disabled={submitting}
                onValueChange={(value) => {
                  updateForm({
                    templateId: String(value),
                    version: "",
                    modelKey: "inherit",
                    reasoningValue: null,
                  });
                }}
              >
                <SelectTrigger aria-label={gt`Template`}>
                  <SelectValue>
                    {selectedTemplate === null ? (
                      <T>Pick a template</T>
                    ) : (
                      <span className="truncate">{selectedTemplate.name}</span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {activeTemplates.map((template) => (
                    <SelectItem key={template.templateId} value={template.templateId}>
                      {template.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {templatesQuery.error !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive"
                >
                  <span className="[overflow-wrap:anywhere]">{templatesQuery.error}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => templatesQuery.refresh()}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : templatesQuery.data === null ? (
                <span role="status" className="text-xs text-muted-foreground">
                  <T>Loading templates…</T>
                </span>
              ) : activeTemplates.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  <T>No active templates yet. Create one first.</T>
                </span>
              ) : null}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Display name</T>
              </span>
              <Input
                value={displayName}
                disabled={submitting}
                onChange={(event) => updateForm({ displayName: event.currentTarget.value })}
                placeholder={selectedTemplate?.name ?? ""}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Version</T>
              </span>
              <Select
                value={selectedVersion === null ? "" : String(selectedVersion)}
                disabled={submitting || selectedTemplate === null}
                onValueChange={(value) => {
                  if (typeof value === "string") updateForm({ version: value });
                }}
              >
                <SelectTrigger aria-label={gt`Version`}>
                  <SelectValue>
                    {selectedVersion === null ? (
                      <T>Pick a version</T>
                    ) : (
                      <span className="truncate">{`v${selectedVersion}`}</span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {versionChoices.map((choice) => (
                    <SelectItem key={choice.version} value={String(choice.version)}>
                      {`v${choice.version}`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            {selectedTemplate === null ? null : (
              <>
                <MemberModelFields
                  choices={modelChoices}
                  providers={modelProviders}
                  settings={settings}
                  inheritModel={templateBaseline}
                  inheritLabel={m(msg("Template default"))}
                  modelKey={modelKey}
                  reasoningValue={reasoningValue}
                  savedOverride={null}
                  disabled={submitting}
                  onChange={(next) =>
                    updateForm({
                      modelKey: next.modelKey,
                      reasoningValue: next.reasoningValue,
                    })
                  }
                />
                {templateEffectiveModel === null ? null : (
                  <p className="text-muted-foreground text-xs" data-member-model-summary>
                    {modelSelectionLabelWithReasoning(
                      templateEffectiveModel,
                      modelChoices,
                      modelProviders,
                      settings,
                    )}
                  </p>
                )}
              </>
            )}
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Runtime mode limit</T>
              </span>
              <Select
                value={runtimeModeLimit}
                disabled={submitting || selectedTemplate === null}
                onValueChange={(value) => {
                  if (value === "inherit" || runtimeModeOptions.includes(value as RuntimeMode)) {
                    updateForm({
                      runtimeModeLimit: runtimeModeOptions.includes(value as RuntimeMode)
                        ? (value as RuntimeMode)
                        : "inherit",
                    });
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Runtime mode limit`}>
                  <SelectValue>
                    {runtimeModeLimit === "inherit" ? (
                      <T>Template default</T>
                    ) : (
                      m(runtimeModeConfig[runtimeModeLimit].label)
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="inherit">
                    <T>Template default</T>
                  </SelectItem>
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
                value={allowMcp === "inherit" ? "inherit" : allowMcp ? "allowed" : "blocked"}
                disabled={submitting || selectedTemplate === null}
                onValueChange={(value) => {
                  if (value === "inherit") updateForm({ allowMcp: "inherit" });
                  else if (value === "allowed") updateForm({ allowMcp: true });
                  else if (value === "blocked") updateForm({ allowMcp: false });
                }}
              >
                <SelectTrigger aria-label={gt`Allow MCP tools`}>
                  <SelectValue>
                    {allowMcp === "inherit"
                      ? m(msg("Template default"))
                      : allowMcp
                        ? m(msg("Allowed"))
                        : m(msg("Blocked"))}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="inherit">
                    <T>Template default</T>
                  </SelectItem>
                  <SelectItem value="allowed">
                    <T>Allowed</T>
                  </SelectItem>
                  <SelectItem value="blocked">
                    <T>Blocked</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </label>
            <MemberFolderAccessFields
              mounts={mountOptions}
              value={normalizeFolderAccess(folderAccess, boundProjectId)}
              boundProjectId={boundProjectId}
              onChange={(next) => updateForm({ folderAccess: next })}
              disabled={submitting || selectedTemplate === null}
            />
          </DialogPanel>
          {error !== null ? (
            <p role="alert" className="px-6 pb-2 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={submitting} onClick={resetAndClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid || !canInstantiate}>
              <T>Add member</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
