// 职责：建群对话框：名称、绑定项目（可选内联新建）及项目访问权限、默认模型、回复策略与移交上限；创建后把新房间交给页面选中。
// 边界：只调用 rooms.create 与 projects.createNew；新房间必须绑定单个 active 项目，由其创建真实宿主线程；旧 0/N 目录形态不再可新建。
// 不变量：项目必填且只能一个；不静默回退 projects[0]（唯一 active 项目可预选）；名称非空；移交上限为非负整数。
import {
  BotId,
  ROOM_DEFAULT_HANDOFF_LIMIT,
  isCertifiedIsolatedModeratorDriver,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RoomFolderAccessMode,
  type RoomGroupEngineMode,
  type RoomId,
  type RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
  type RoomReplyPolicy,
  type RuntimeMode,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { projectEnvironment } from "../../state/projects";
import {
  createRoomModelValidator,
  resolveRoomDefaultModelSelectionResult,
} from "@n9tools/shared/roomModelDefaults";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import { formatModelSelectionLabel } from "../../providerInstances";
import { botModelChoiceMatchesModel, botModelChoices } from "../chat/threadN9BotsPanel.logic";
import {
  DEFAULT_MODEL_ROOM_ERROR,
  type RoomModelFailureKind,
} from "@n9tools/client-runtime/state/rooms";
import { squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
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
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { isScratchProject } from "@n9tools/client-runtime/state/projects";
import {
  runtimeModeConfig,
  runtimeModeDenial,
  runtimeModeOptions,
} from "../chat/runtimeModeConfig";
import { NoAgentNotice, useRoomLacksAgent } from "./NoAgentNotice";
import { botEnvironment, roomEnvironment } from "./roomAtoms";
import { roomCommandFailureInfo } from "./roomCommandResult";

interface CreatedProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot?: string;
}

interface CreateRoomFormState {
  readonly name: string;
  /** An explicit project choice; empty means derive from default/auto selection. */
  readonly projectId: string;
  readonly projectAccess: RoomFolderAccessMode;
  readonly runtimeModeCeiling: RuntimeMode;
  readonly creatingProject: boolean;
  readonly newProjectName: string;
  readonly createdProjects: ReadonlyArray<CreatedProject>;
  readonly modelKey: string;
  readonly collaborationMode: RoomGroupEngineMode;
  readonly selectedBotIds: ReadonlyArray<string>;
  readonly leadBotId: string | null;
  readonly replyPolicy: RoomReplyPolicy;
  readonly handoffLimit: string;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly errorKind: RoomModelFailureKind | null;
}

const EMPTY_FORM: CreateRoomFormState = {
  name: "",
  projectId: "",
  projectAccess: "read-write",
  runtimeModeCeiling: "full-access",
  creatingProject: false,
  newProjectName: "",
  createdProjects: [],
  modelKey: "",
  collaborationMode: "moderated",
  selectedBotIds: [],
  leadBotId: null,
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
  /** Project offered first, e.g. the project of the thread the person came from. */
  readonly defaultProjectId?: ProjectId | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const addBotMember = useAtomCommand(roomEnvironment.addBotMember, { reportFailure: false });
  const updateOrchestration = useAtomCommand(roomEnvironment.updateOrchestration, {
    reportFailure: false,
  });
  const createProject = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const canCreateProject = useAtomValue(
    projectEnvironment.createNew.permissionAtom(props.environmentId),
  );
  const botsQuery = useEnvironmentQuery(
    props.open && botEnvironment?.list
      ? botEnvironment.list({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const activeBots = (botsQuery?.data?.bots ?? []).filter((bot) => bot.status === "active");
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const settings = useEnvironmentSettings(props.environmentId);
  const managedPolicy = useManagedPolicy(props.environmentId);
  const providersValue = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const providers = providersValue ?? [];
  const providersLoaded = providersValue !== null;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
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
  }>(() => ({ scope: scopeKey, form: EMPTY_FORM }));
  const form = storedForm.scope === scopeKey ? storedForm.form : EMPTY_FORM;
  const updateForm = (patch: Partial<CreateRoomFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : EMPTY_FORM;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const updateFormWith = (
    transform: (current: CreateRoomFormState) => Partial<CreateRoomFormState>,
  ) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : EMPTY_FORM;
      return { scope: scopeKey, form: { ...base, ...transform(base) } };
    });
  };
  const activeScopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  const inFlightScopeRef = useRef<string | null>(null);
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

  const {
    name,
    projectId: chosenProjectId,
    projectAccess,
    runtimeModeCeiling,
    creatingProject,
    newProjectName,
    createdProjects,
    modelKey,
    collaborationMode,
    selectedBotIds,
    leadBotId,
    replyPolicy,
    handoffLimit,
    submitting,
    error,
    errorKind,
  } = form;
  const isBotUnsupportedAsModerator = (botId: string): boolean => {
    const bot = activeBots.find((candidate) => candidate.botId === botId);
    if (bot === undefined) return false;
    const effectiveModel =
      bot.overrides.defaultModel?.mode === "override"
        ? bot.overrides.defaultModel.value
        : bot.baseline.defaultModel;
    const providerInstanceId = effectiveModel?.instanceId;
    if (providerInstanceId === undefined) return false;
    const provider = providers.find((candidate) => candidate.instanceId === providerInstanceId);
    return provider !== undefined && !isCertifiedIsolatedModeratorDriver(provider.driver);
  };
  const pickDefaultLeadBotId = (botIds: ReadonlyArray<string>): string | null =>
    botIds.find((id) => !isBotUnsupportedAsModerator(id)) ?? botIds[0] ?? null;
  const effectiveLeadBotId =
    collaborationMode === "moderated"
      ? leadBotId !== null && selectedBotIds.includes(leadBotId)
        ? leadBotId
        : pickDefaultLeadBotId(selectedBotIds)
      : null;
  const effectiveLeadUnsupported =
    collaborationMode === "moderated" &&
    effectiveLeadBotId !== null &&
    isBotUnsupportedAsModerator(effectiveLeadBotId);
  const toggleBotSelection = (botId: string) => {
    updateFormWith((current) => {
      const exists = current.selectedBotIds.includes(botId);
      const nextSelected = exists
        ? current.selectedBotIds.filter((id) => id !== botId)
        : [...current.selectedBotIds, botId];
      const nextLead =
        current.leadBotId !== null && nextSelected.includes(current.leadBotId)
          ? current.leadBotId
          : pickDefaultLeadBotId(nextSelected);
      return { selectedBotIds: nextSelected, leadBotId: nextLead };
    });
  };
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const scratchWorkspaceRoot = config?.scratchWorkspaceRoot ?? null;
  const snapshotProjects = (snapshot?.projects ?? []).filter(
    (project) =>
      (project.archivedAt ?? null) === null &&
      !isScratchProject(
        { ...project, workspaceRoot: project.workspaceRoot ?? "" },
        scratchWorkspaceRoot,
      ),
  );
  const projectsById = new Map<ProjectId, CreatedProject | (typeof snapshotProjects)[number]>();
  for (const project of snapshotProjects) projectsById.set(project.id, project);
  for (const project of createdProjects) {
    if (!projectsById.has(project.id)) projectsById.set(project.id, project);
  }
  const projects = [...projectsById.values()].toSorted((left, right) =>
    left.title.localeCompare(right.title),
  );
  const activeProjects = projects as ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot?: string;
    readonly archivedAt?: string | null;
  }>;
  const activeIds = new Set(activeProjects.map((project) => project.id));
  const defaultProjectId =
    props.defaultProjectId != null && activeIds.has(props.defaultProjectId)
      ? props.defaultProjectId
      : null;
  const storedProjectId =
    chosenProjectId.length > 0 && activeIds.has(chosenProjectId as ProjectId)
      ? (chosenProjectId as ProjectId)
      : null;
  const autoProjectId =
    activeProjects.length === 1 ? (activeProjects[0]?.id ?? null) : defaultProjectId;
  const effectiveProjectId = storedProjectId ?? defaultProjectId ?? autoProjectId;
  const primaryProject =
    effectiveProjectId === null
      ? null
      : (activeProjects.find((project) => project.id === effectiveProjectId) ?? null);
  const showProjectForm = creatingProject || activeProjects.length === 0;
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
        projectId: effectiveProjectId,
        project: primaryProject,
        now,
      })
    : null;
  const projectDefaultSelection = resolution?.selection ?? null;
  const projectIssue = resolution?.issue ?? null;
  const validateModel = createRoomModelValidator({
    settings,
    providers: scopedProviders,
    projectId: effectiveProjectId,
    project: primaryProject,
  });
  const modelChoices = botModelChoices(scopedProviders, settings, {
    projectId: effectiveProjectId,
    includeProjectEnabledInstances: true,
  }).filter((choice) => validateModel({ instanceId: choice.instanceId, model: choice.model }).ok);
  const matchesSelection = (
    choice: (typeof modelChoices)[number],
    selection: ModelSelection,
  ): boolean =>
    choice.instanceId === selection.instanceId &&
    botModelChoiceMatchesModel(choice, selection.model);
  const projectDefaultChoice =
    projectDefaultSelection === null
      ? null
      : (modelChoices.find((choice) => matchesSelection(choice, projectDefaultSelection)) ?? null);
  const projectDefaultKey =
    projectDefaultSelection === null
      ? ""
      : (projectDefaultChoice?.key ??
        `${projectDefaultSelection.instanceId}:${projectDefaultSelection.model}`);
  const validModelKey =
    modelKey.length > 0 && modelChoices.some((choice) => choice.key === modelKey) ? modelKey : "";
  const selectedModelKey = validModelKey.length > 0 ? validModelKey : projectDefaultKey;
  const selectedModelChoice =
    modelChoices.find((choice) => choice.key === selectedModelKey) ?? null;
  const modelChoiceBaseLabel = (choice: (typeof modelChoices)[number]): string =>
    choice.displayName !== undefined && choice.name !== undefined
      ? `${choice.displayName} · ${choice.name}`
      : choice.label;
  const modelChoiceLabel = (choice: (typeof modelChoices)[number]): string =>
    `${modelChoiceBaseLabel(choice)} (${choice.instanceId})`;
  const selectedModelLabel =
    selectedModelChoice === null
      ? projectDefaultSelection !== null
        ? formatModelSelectionLabel(projectDefaultSelection, scopedProviders, settings)
        : messages(msg("Choose a model"))
      : modelChoiceLabel(selectedModelChoice);
  const modelLoading = !providersLoaded || (workspaceScanning && projectDefaultSelection === null);
  const modelUnavailable =
    providersLoaded && modelChoices.length === 0 && projectDefaultSelection === null;
  const chosenModel =
    validModelKey.length === 0
      ? null
      : (modelChoices.find((choice) => choice.key === validModelKey) ?? null);
  // Unmodified dialogs leave model resolution to the server, preserving project defaults/options/fallback.
  const explicitModelSelection: ModelSelection | null =
    chosenModel === null
      ? null
      : projectDefaultChoice !== null && chosenModel.key === projectDefaultChoice.key
        ? null
        : { instanceId: chosenModel.instanceId, model: chosenModel.model };
  // "1.5" is not a count; parseInt would silently save 1.
  const limit = /^\d+$/u.test(handoffLimit.trim()) ? Number(handoffLimit) : Number.NaN;
  const runtimeModeChoices = runtimeModeOptions.map((mode) => ({
    mode,
    label: messages(runtimeModeConfig[mode].label),
    disabledReason: runtimeModeDenial(managedPolicy, mode, messages),
  }));
  const managedCeiling = managedPolicy?.limits?.maxRuntimeMode;
  const selectedRuntimeModeCeiling =
    managedCeiling !== undefined &&
    runtimeModeDenial(managedPolicy, runtimeModeCeiling, messages) !== undefined
      ? managedCeiling
      : runtimeModeCeiling;
  const lacksAgent = useRoomLacksAgent(props.environmentId, effectiveProjectId);
  const valid =
    !lacksAgent &&
    /[^\s\p{Cf}]/u.test(name) &&
    Number.isSafeInteger(limit) &&
    !submitting &&
    !showProjectForm &&
    effectiveProjectId !== null &&
    !modelUnavailable;

  const resetAndClose = () => {
    if (submitting) return;
    setProjectError(null);
    setProjectBusy(false);
    setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
    props.onOpenChange(false);
  };

  const submitProject = async () => {
    const projectName = newProjectName.trim();
    if (projectName.length === 0 || projectBusy || !canCreateProject) return;
    const submitScope = scopeKey;
    setProjectBusy(true);
    setProjectError(null);
    const result = await createProject({
      environmentId: props.environmentId,
      input: { name: projectName },
    });
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    setProjectBusy(false);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setProjectError(
        failure instanceof Error && failure.message.trim().length > 0
          ? failure.message
          : messages(msg("Could not create the project")),
      );
      return;
    }
    const { projectId, workspaceRoot } = result.value;
    updateFormWith((current) => ({
      projectId: String(projectId),
      modelKey: "",
      creatingProject: false,
      newProjectName: "",
      createdProjects: [
        ...current.createdProjects.filter((project) => project.id !== projectId),
        { id: projectId, title: projectName, workspaceRoot },
      ],
      error: null,
      errorKind: null,
    }));
  };

  const submit = async () => {
    const submitScope = scopeKey;
    // A second submit in the same tick still sees the old `submitting` state.
    if (!valid || effectiveProjectId === null || inFlightScopeRef.current === submitScope) return;
    inFlightScopeRef.current = submitScope;
    updateForm({ submitting: true, error: null, errorKind: null });
    const initialOrchestration: RoomOrchestrationPolicy = {
      mode: "group_engine",
      engineMode: collaborationMode,
      moderatorInstanceId: null,
      maxTurnsPerRound: 4,
    };
    const result = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        projectId: effectiveProjectId,
        mountedFolders: [{ projectId: effectiveProjectId, access: projectAccess }],
        replyPolicy,
        handoffLimit: limit,
        runtimeModeCeiling: selectedRuntimeModeCeiling,
        orchestration: initialOrchestration,
        ...(explicitModelSelection === null ? {} : { modelSelection: explicitModelSelection }),
      },
    }).finally(() => {
      if (inFlightScopeRef.current === submitScope) {
        inFlightScopeRef.current = null;
      }
    });
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailureInfo(result);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure.message, errorKind: failure.kind });
      return;
    }
    if (result._tag === "Success") {
      const createdRoomId = result.value.room.id as RoomId;
      let chosenLeadInstanceId: RoomMemberInstanceId | null = null;
      const setupFailures: Array<string> = [];
      for (const botId of selectedBotIds) {
        const added = await addBotMember({
          environmentId: props.environmentId,
          input: { roomId: createdRoomId, botId: BotId.make(botId) },
        });
        const addFailure = roomCommandFailureInfo(added);
        if (addFailure !== null) {
          const botName = activeBots.find((bot) => bot.botId === botId)?.name ?? botId;
          setupFailures.push(`${botName}: ${addFailure.message}`);
          continue;
        }
        if (added._tag === "Success" && botId === effectiveLeadBotId) {
          chosenLeadInstanceId = added.value.instanceId;
        }
      }
      // Server auto-promotes the first bot to Lead; update if the user picked another bot as Lead.
      if (
        collaborationMode === "moderated" &&
        chosenLeadInstanceId !== null &&
        effectiveLeadBotId !== selectedBotIds[0]
      ) {
        const leadResult = await updateOrchestration({
          environmentId: props.environmentId,
          input: {
            roomId: createdRoomId,
            orchestration: {
              mode: "group_engine",
              engineMode: "moderated",
              moderatorInstanceId: chosenLeadInstanceId,
              maxTurnsPerRound: 4,
            },
          },
        });
        const leadFailure = roomCommandFailureInfo(leadResult);
        if (leadFailure !== null) {
          setupFailures.push(leadFailure.message);
        }
      }
      if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
      props.onCreated(result.value.room.id);
      if (setupFailures.length > 0) {
        updateForm({
          submitting: false,
          error: setupFailures.join("; "),
          errorKind: null,
        });
        return;
      }
      setStoredForm({ scope: submitScope, form: EMPTY_FORM });
    } else {
      setStoredForm({ scope: submitScope, form: EMPTY_FORM });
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
        if (!open) {
          setProjectError(null);
          setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
        }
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
                A room belongs to one project and works in its workspace. Pick an active project and
                a read-only or read-write access for this room.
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
                <T>Project</T>
              </legend>
              {showProjectForm ? (
                <div className="flex flex-col gap-2 rounded-md border border-border/60 p-2.5">
                  {activeProjects.length === 0 ? (
                    <span className="text-muted-foreground text-xs">
                      <T>No active projects. Create one to host this room.</T>
                    </span>
                  ) : null}
                  <Input
                    value={newProjectName}
                    disabled={projectBusy || submitting}
                    onChange={(event) => updateForm({ newProjectName: event.currentTarget.value })}
                    placeholder={gt`New project name`}
                    aria-label={gt`New project name`}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      disabled={
                        projectBusy ||
                        submitting ||
                        !canCreateProject ||
                        newProjectName.trim().length === 0
                      }
                      onClick={() => void submitProject()}
                    >
                      <T>Create project</T>
                    </Button>
                    {activeProjects.length === 0 ? null : (
                      <Button
                        type="button"
                        size="compact"
                        variant="ghost"
                        disabled={projectBusy || submitting}
                        onClick={() => {
                          setProjectError(null);
                          updateForm({ creatingProject: false, newProjectName: "" });
                        }}
                      >
                        <T>Use existing project</T>
                      </Button>
                    )}
                  </div>
                  {projectError === null ? null : (
                    <p role="alert" className="text-destructive text-xs">
                      {projectError}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <Select
                    value={effectiveProjectId ?? ""}
                    disabled={submitting}
                    onValueChange={(value) => {
                      if (typeof value !== "string") return;
                      if (value === "__new__") {
                        if (!canCreateProject) return;
                        setProjectError(null);
                        updateForm({ creatingProject: true, newProjectName: "", modelKey: "" });
                        return;
                      }
                      updateForm({ projectId: value, modelKey: "" });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Project`}>
                      <SelectValue>
                        {primaryProject === null ? <T>Choose a project</T> : primaryProject.title}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {activeProjects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                      <SelectItem value="__new__" disabled={!canCreateProject}>
                        <T>New project…</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                  {primaryProject?.workspaceRoot === undefined ? null : (
                    <span className="truncate text-muted-foreground text-xs">
                      {primaryProject.workspaceRoot}
                    </span>
                  )}
                </>
              )}
            </fieldset>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Project access</T>
              </span>
              <Select
                value={projectAccess}
                disabled={submitting}
                onValueChange={(value) => {
                  if (value === "read-only" || value === "read-write") {
                    updateForm({ projectAccess: value });
                  }
                }}
              >
                <SelectTrigger
                  aria-label={`${gt`Project access`}${
                    primaryProject === null ? "" : `: ${primaryProject.title}`
                  }`}
                >
                  <SelectValue>
                    {projectAccess === "read-only" ? <T>Read-only</T> : <T>Read-write</T>}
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
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Room permission ceiling</T>
              </span>
              <Select
                value={selectedRuntimeModeCeiling}
                disabled={submitting}
                onValueChange={(value) => {
                  if (
                    value === "approval-required" ||
                    value === "auto-accept-edits" ||
                    value === "auto" ||
                    value === "full-access"
                  ) {
                    updateForm({ runtimeModeCeiling: value });
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Room permission ceiling`}>
                  <SelectValue>
                    {messages(runtimeModeConfig[selectedRuntimeModeCeiling].label)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {runtimeModeChoices.map((choice) => (
                    <SelectItem
                      key={choice.mode}
                      value={choice.mode}
                      disabled={choice.disabledReason !== undefined}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span>{choice.label}</span>
                        {choice.disabledReason === undefined ? null : (
                          <span className="text-muted-foreground text-xs">
                            {choice.disabledReason}
                          </span>
                        )}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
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
                          {modelChoiceLabel(choice)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <span className="text-muted-foreground text-xs">
                    <T>Used by the room's host thread in the selected project.</T>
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
            <fieldset className="flex flex-col gap-1.5 text-sm">
              <legend className="mb-1 font-medium">
                <T>Collaboration mode</T>
              </legend>
              <div
                role="radiogroup"
                aria-label={gt`Collaboration mode`}
                className="grid grid-cols-3 gap-1.5"
              >
                {(
                  [
                    {
                      value: "moderated" as const,
                      label: messages(msg("Coordinator-led")),
                      hint: messages(msg("Lead assigns and summarizes")),
                    },
                    {
                      value: "free_form" as const,
                      label: messages(msg("Free form")),
                      hint: messages(msg("Direct @mentions run in parallel")),
                    },
                    {
                      value: "round_robin" as const,
                      label: messages(msg("Round robin")),
                      hint: messages(msg("Members take turns in order")),
                    },
                  ] as const
                ).map((option) => {
                  const selected = collaborationMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={submitting}
                      className={cn(
                        "flex cursor-pointer flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/60 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                      onClick={() => updateForm({ collaborationMode: option.value })}
                    >
                      <span className="font-medium text-xs text-foreground">{option.label}</span>
                      <span className="text-2xs text-muted-foreground">{option.hint}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
            {activeBots.length > 0 ? (
              <fieldset className="flex flex-col gap-1.5 text-sm">
                <legend className="mb-1 font-medium">
                  <T>Initial Bots (optional)</T>
                </legend>
                <div className="flex flex-wrap gap-1.5">
                  {activeBots.map((bot) => {
                    const checked = selectedBotIds.includes(bot.botId);
                    const isLead = effectiveLeadBotId === bot.botId;
                    return (
                      <button
                        key={bot.botId}
                        type="button"
                        aria-pressed={checked}
                        disabled={submitting}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          checked
                            ? "border-primary bg-primary/10 font-medium text-foreground"
                            : "border-border/60 bg-background text-muted-foreground hover:bg-accent/50",
                        )}
                        onClick={() => toggleBotSelection(bot.botId)}
                      >
                        <span>{bot.name}</span>
                        {checked && isLead ? (
                          <span className="rounded bg-primary/20 px-1 py-0.25 text-3xs font-medium text-primary">
                            <T>Lead</T>
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                {collaborationMode === "moderated" && selectedBotIds.length > 1 ? (
                  <label className="mt-1 flex flex-col gap-1 text-xs">
                    <span className="font-medium text-foreground">
                      <T>Team Lead</T>
                    </span>
                    <Select
                      value={effectiveLeadBotId ?? ""}
                      disabled={submitting}
                      onValueChange={(value) => {
                        if (typeof value === "string" && value.length > 0) {
                          updateForm({ leadBotId: value });
                        }
                      }}
                    >
                      <SelectTrigger aria-label={gt`Team Lead`}>
                        <SelectValue>
                          {activeBots.find((bot) => bot.botId === effectiveLeadBotId)?.name ??
                            messages(msg("First selected Bot"))}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {selectedBotIds.map((botId) => {
                          const bot = activeBots.find((candidate) => candidate.botId === botId);
                          if (bot === undefined) return null;
                          return (
                            <SelectItem key={bot.botId} value={bot.botId}>
                              {bot.name}
                            </SelectItem>
                          );
                        })}
                      </SelectPopup>
                    </Select>
                  </label>
                ) : null}
                {effectiveLeadUnsupported ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    <T>
                      This bot's provider does not support isolated Coordinator-led mode. Choose a
                      Claude or Codex Lead, or switch to Free form or Round robin.
                    </T>
                  </p>
                ) : null}
              </fieldset>
            ) : null}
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
            {lacksAgent ? (
              <NoAgentNotice environmentId={props.environmentId} onLeave={resetAndClose} />
            ) : null}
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
