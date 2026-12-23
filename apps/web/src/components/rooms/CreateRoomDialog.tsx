// 职责：建群对话框：名称、按需挂载的 0/1/N 个目录及每目录权限、回复策略与移交上限；创建后把新房间交给页面选中。
// 边界：只调用 rooms.create，且不带宿主线程：服务端仅在挂载至少一个目录时为房间创建宿主线程；0 目录房间没有真实宿主线程。
// 不变量：允许 0 目录纯群聊且绝不回退 projects[0] 或 projectId "__chat__"；名称非空；移交上限为非负整数。
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RoomFolderAccessMode,
  type RoomReplyPolicy,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { environmentSnapshotAtom } from "../../state/shell";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  resolveRoomDefaultModelSelectionResult,
  validateRoomModelSelection,
} from "@n9tools/shared/roomModelDefaults";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import { botModelChoices } from "../chat/threadN9BotsPanel.logic";
import {
  DEFAULT_MODEL_ROOM_ERROR,
  type RoomModelFailureKind,
} from "@n9tools/client-runtime/state/rooms";
import { useProviderWorkspaceSnapshotsScanning } from "../chat/useProviderWorkspaceSnapshotRefresh";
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
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailureInfo } from "./roomCommandResult";

interface RoomFolderSelection {
  readonly projectId: ProjectId;
  readonly access: RoomFolderAccessMode;
}

interface CreateRoomFormState {
  readonly name: string;
  readonly modelKey: string;
  /** Folders mounted on the new room; empty means a chat-only room. */
  readonly folders: ReadonlyArray<RoomFolderSelection>;
  readonly replyPolicy: RoomReplyPolicy;
  readonly handoffLimit: string;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly errorKind: RoomModelFailureKind | null;
}

const EMPTY_FORM: CreateRoomFormState = {
  name: "",
  modelKey: "",
  folders: [],
  replyPolicy: "mentions",
  handoffLimit: String(ROOM_DEFAULT_HANDOFF_LIMIT),
  submitting: false,
  error: null,
  errorKind: null,
};

export function CreateRoomDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (roomId: string) => void;
  /** Folder offered first, e.g. the project of the thread the person came from. */
  readonly defaultProjectId?: ProjectId | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const settings = useEnvironmentSettings(props.environmentId);
  const providersValue = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const providers = providersValue ?? [];
  const providersLoaded = providersValue !== null;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const initialForm: CreateRoomFormState =
    props.defaultProjectId == null
      ? EMPTY_FORM
      : { ...EMPTY_FORM, folders: [{ projectId: props.defaultProjectId, access: "read-write" }] };
  const scopeKey = `${props.environmentId}\u0000${props.open ? "open" : "closed"}\u0000${props.defaultProjectId ?? ""}`;
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- refreshes the usage-window clock when the dialog opens
  useEffect(() => {
    if (!props.open) return;
    // oxlint-disable-next-line react/set-state-in-effect -- refreshes the usage-window clock when the dialog opens
    setNow(Date.now());
  }, [props.open]);
  const [storedForm, setStoredForm] = useState<{
    readonly scope: string;
    readonly form: CreateRoomFormState;
  }>(() => ({ scope: scopeKey, form: initialForm }));
  const form = storedForm.scope === scopeKey ? storedForm.form : initialForm;
  const updateForm = (patch: Partial<CreateRoomFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : initialForm;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const activeScopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- guards late create callbacks after the dialog closes or switches environment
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

  const { name, modelKey, folders, replyPolicy, handoffLimit, submitting, error, errorKind } = form;
  const projects = (snapshot?.projects ?? [])
    .filter((project) => (project.archivedAt ?? null) === null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const selected = folders.filter((folder) =>
    projects.some((project) => project.id === folder.projectId),
  );
  // The first mounted folder is the primary project that owns the host thread and its default model.
  const primaryProjectId = selected[0]?.projectId ?? null;
  const primaryProject =
    snapshot?.projects.find((project) => project.id === primaryProjectId) ?? null;
  const scopedProviders = withWorkspaceProviderModels(providers, primaryProject?.workspaceRoot);
  const workspaceSnapshotEnabled =
    props.open &&
    config?.environment?.capabilities?.providerWorkspaceSnapshotsOnDemand === true &&
    primaryProject?.workspaceRoot !== undefined;
  const workspaceScanning = useProviderWorkspaceSnapshotsScanning({
    environmentId: props.environmentId,
    cwd: workspaceSnapshotEnabled ? primaryProject.workspaceRoot : null,
    instanceIds: workspaceSnapshotEnabled
      ? scopedProviders
          .filter(
            (provider) =>
              provider.enabled &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.availability !== "unavailable",
          )
          .map((provider) => provider.instanceId)
      : [],
  });
  const resolution = providersLoaded
    ? resolveRoomDefaultModelSelectionResult({
        settings,
        providers,
        projectId: primaryProjectId,
        project: primaryProject,
        now,
      })
    : null;
  const projectDefaultSelection = resolution?.selection ?? null;
  const projectIssue = resolution?.issue ?? null;
  const modelChoices = botModelChoices(
    providerInstanceEntriesFor(scopedProviders, settings, primaryProjectId),
  ).filter(
    (choice) =>
      validateRoomModelSelection({
        selection: { instanceId: choice.instanceId, model: choice.model },
        settings,
        providers: scopedProviders,
        projectId: primaryProjectId,
        project: primaryProject,
      }).ok,
  );
  const matchesSelection = (
    choice: (typeof modelChoices)[number],
    selection: ModelSelection,
  ): boolean =>
    choice.instanceId === selection.instanceId &&
    (choice.model === selection.model ||
      choice.aliases?.some((alias) => alias.toLowerCase() === selection.model.toLowerCase()) ===
        true);
  const projectDefaultChoice =
    projectDefaultSelection === null
      ? null
      : (modelChoices.find((choice) => matchesSelection(choice, projectDefaultSelection)) ?? null);
  const projectDefaultKey =
    projectDefaultSelection === null
      ? ""
      : (projectDefaultChoice?.key ??
        `${projectDefaultSelection.instanceId}:${projectDefaultSelection.model}`);
  const selectedModelKey = modelKey.length > 0 ? modelKey : projectDefaultKey;
  const selectedModelChoice =
    modelChoices.find((choice) => choice.key === selectedModelKey) ?? null;
  const selectedModelLabel =
    selectedModelChoice?.label ??
    (modelKey.length === 0 && projectDefaultSelection !== null
      ? `${projectDefaultSelection.model} · ${projectDefaultSelection.instanceId}`
      : messages(msg("Choose a model")));
  const modelLoading = !providersLoaded || (workspaceScanning && projectDefaultSelection === null);
  const chosenModel =
    modelKey.length === 0 ? null : (modelChoices.find((choice) => choice.key === modelKey) ?? null);
  // Unmodified dialogs leave model resolution to the server, preserving project defaults/options/fallback.
  const explicitModelSelection: ModelSelection | null =
    chosenModel === null
      ? null
      : projectDefaultChoice !== null && chosenModel.key === projectDefaultChoice.key
        ? null
        : { instanceId: chosenModel.instanceId, model: chosenModel.model };
  const limit = Number.parseInt(handoffLimit, 10);
  const valid = name.trim().length > 0 && Number.isFinite(limit) && limit >= 0 && !submitting;

  const resetAndClose = () => {
    if (submitting) return;
    setStoredForm({ scope: scopeKey, form: initialForm });
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null, errorKind: null });
    const result = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        mountedFolders: selected.map(({ projectId, access }) => ({ projectId, access })),
        replyPolicy,
        handoffLimit: limit,
        ...(explicitModelSelection === null ? {} : { modelSelection: explicitModelSelection }),
      },
    });
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailureInfo(result);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure.message, errorKind: failure.kind });
      return;
    }
    setStoredForm({ scope: submitScope, form: initialForm });
    if (result._tag === "Success") {
      props.onCreated(result.value.room.id);
    }
    props.onOpenChange(false);
  };

  const localizedModelFailure = (kind: RoomModelFailureKind | null): string | null =>
    kind === "default_model_missing"
      ? messages(msg("Choose a default model in Settings before creating a room in this folder."))
      : kind === "provider_disabled"
        ? messages(
            msg(
              "The selected provider is disabled for this project. Choose another model or update its project settings.",
            ),
          )
        : kind === "provider_unavailable"
          ? messages(
              msg(
                "The selected provider is unavailable. Choose another model or check provider settings.",
              ),
            )
          : kind === "model_unavailable"
            ? messages(
                msg(
                  "The selected model is not available for its provider. Choose another model or update the provider.",
                ),
              )
            : kind === "invalid_model_options"
              ? messages(
                  msg(
                    "The selected model options are not supported. Choose another model or reset its options.",
                  ),
                )
              : null;
  const localizedError = localizedModelFailure(errorKind) ?? error;
  const showModelSettings =
    errorKind === "default_model_missing" ||
    errorKind === "provider_disabled" ||
    errorKind === "provider_unavailable" ||
    errorKind === "model_unavailable" ||
    error === DEFAULT_MODEL_ROOM_ERROR;

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && submitting) return;
        if (!open) setStoredForm({ scope: scopeKey, form: initialForm });
        props.onOpenChange(open);
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New room</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                A room gathers bots around your messages. Bots work in the room's folders; each
                mounted folder has its own read-only or read-write access.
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
                onChange={(event) => updateForm({ name: event.currentTarget.value })}
                placeholder={gt`release room`}
                autoFocus
              />
            </label>
            <fieldset className="flex flex-col gap-1.5 text-sm">
              <legend className="mb-1.5 font-medium">
                <T>Folders (optional)</T>
              </legend>
              {projects.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  <T>No projects available. You can still create a chat-only room.</T>
                </span>
              ) : (
                <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
                  {projects.map((project) => {
                    const selectedFolder =
                      selected.find((folder) => folder.projectId === project.id) ?? null;
                    return (
                      <div key={project.id} className="flex items-center gap-2">
                        <label className="flex cursor-pointer items-center gap-2">
                          <Checkbox
                            checked={selectedFolder !== null}
                            disabled={submitting}
                            onCheckedChange={(checked) =>
                              updateForm({
                                folders:
                                  checked === true
                                    ? [
                                        ...selected.filter(
                                          (folder) => folder.projectId !== project.id,
                                        ),
                                        { projectId: project.id, access: "read-write" },
                                      ]
                                    : selected.filter((folder) => folder.projectId !== project.id),
                              })
                            }
                          />
                          <span className="truncate">{project.title}</span>
                        </label>
                        {selectedFolder === null ? null : (
                          <Select
                            value={selectedFolder.access}
                            disabled={submitting}
                            onValueChange={(value) =>
                              updateForm({
                                folders: selected.map((folder) =>
                                  folder.projectId === project.id && value === "read-only"
                                    ? { ...folder, access: "read-only" }
                                    : folder.projectId === project.id && value === "read-write"
                                      ? { ...folder, access: "read-write" }
                                      : folder,
                                ),
                              })
                            }
                          >
                            <SelectTrigger aria-label={`${gt`Folder access`}: ${project.title}`}>
                              <SelectValue>
                                {selectedFolder.access === "read-only" ? (
                                  <T>Read-only</T>
                                ) : (
                                  <T>Read-write</T>
                                )}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              <SelectItem value="read-only">
                                <T>Read-only</T>
                              </SelectItem>
                              <SelectItem value="read-write">
                                <T>Read-write</T>
                              </SelectItem>
                            </SelectPopup>
                          </Select>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </fieldset>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Default model</T>
              </span>
              {modelLoading ? (
                <p role="status" className="text-muted-foreground text-xs">
                  <T>Loading models…</T>
                </p>
              ) : modelChoices.length === 0 ? (
                projectDefaultSelection !== null ? (
                  <p className="text-muted-foreground text-xs">
                    {projectDefaultSelection.model} · {projectDefaultSelection.instanceId}
                  </p>
                ) : (
                  <p className="text-muted-foreground text-xs">
                    <T>No model available</T>{" "}
                    <Link to="/settings/providers" className="text-primary hover:underline">
                      <T>Manage providers</T>
                    </Link>
                  </p>
                )
              ) : (
                <>
                  <Select
                    value={selectedModelKey}
                    disabled={submitting}
                    onValueChange={(value) => updateForm({ modelKey: String(value) })}
                  >
                    <SelectTrigger aria-label={gt`Default model`}>
                      <SelectValue>{selectedModelLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {modelChoices.map((choice) => (
                        <SelectItem key={choice.key} value={choice.key}>
                          {choice.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <span className="text-muted-foreground text-xs">
                    <T>
                      Used by the room's host thread when folders are mounted. 0-folder chat rooms
                      need no model.
                    </T>
                  </span>
                </>
              )}
              {!modelLoading &&
              projectIssue !== null &&
              projectIssue.code !== "default_model_missing" ? (
                <p role="status" className="text-destructive text-xs">
                  {localizedModelFailure(projectIssue.code)}
                </p>
              ) : null}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Who replies</T>
              </span>
              <Select
                value={replyPolicy}
                disabled={submitting}
                onValueChange={(value) =>
                  updateForm({ replyPolicy: value === "all" ? "all" : "mentions" })
                }
              >
                <SelectTrigger aria-label={gt`Who replies`}>
                  <SelectValue>
                    {replyPolicy === "mentions" ? (
                      <T>Only @-mentioned bots</T>
                    ) : (
                      <T>Every bot member</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="mentions">
                    <T>Only @-mentioned bots</T>
                  </SelectItem>
                  <SelectItem value="all">
                    <T>Every bot member</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Handoff limit</T>
              </span>
              <Input
                type="number"
                min={0}
                disabled={submitting}
                value={handoffLimit}
                onChange={(event) => updateForm({ handoffLimit: event.currentTarget.value })}
                aria-label={gt`Handoff limit`}
              />
              <span className="text-xs text-muted-foreground">
                <T>Bot-to-bot handoffs pause the room at this count.</T>
              </span>
            </label>
          </DialogPanel>
          {localizedError !== null ? (
            <div role="alert" className="flex flex-col gap-1 px-6 pb-2 text-sm text-destructive">
              <p>{localizedError}</p>
              {showModelSettings ? (
                <Link
                  to="/settings/threads"
                  hash="default-model"
                  className="text-primary hover:underline"
                >
                  <T>Open default model settings</T>
                </Link>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={submitting} onClick={resetAndClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid || !canCreate}>
              <T>Create room</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
