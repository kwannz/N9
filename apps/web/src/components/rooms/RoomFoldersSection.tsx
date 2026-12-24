// 职责：房间上下文面板的「项目」节：绑定房间显示单个项目与访问权限；legacy 房间显示只读提示并提供绑定项目对话框。
// 边界：只调用 rooms.setFolderAccess / rooms.stop / rooms.bindProject；项目名称来自外壳快照，服务端负责校验与拒绝。
// 不变量：每个房间只属于一个项目，不在此处添加或移除文件夹；legacy 绑定前不修改其历史数据，绑定需用户显式选项目。
import type { AsyncResult } from "effect/reactivity";
import {
  roomProjectBinding,
  type EnvironmentId,
  type ProjectId,
  type Room,
  type RoomFolderAccessMode,
  type ModelSelection,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { FolderIcon, LinkIcon } from "lucide-react";
import { useState } from "react";

import type { RoomModelFailureKind } from "@n9tools/client-runtime/state/rooms";
import { isScratchProject } from "@n9tools/client-runtime/state/projects";
import {
  createRoomModelValidator,
  resolveRoomDefaultModelSelectionResult,
} from "@n9tools/shared/roomModelDefaults";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { environmentSnapshotAtom } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure, roomCommandFailureInfo } from "./roomCommandResult";
import { roomFolderRows } from "./roomContext.logic";

function localizedModelFailure(
  kind: RoomModelFailureKind | null,
  resolve: ReturnType<typeof useMessages>,
): string | null {
  return kind === "default_model_missing"
    ? resolve(msg("Choose a default model in Settings before creating a room in this folder."))
    : kind === "provider_disabled"
      ? resolve(
          msg(
            "The selected provider is disabled for this project. Choose another model or update its project settings.",
          ),
        )
      : kind === "provider_unavailable"
        ? resolve(
            msg(
              "The selected provider is unavailable. Choose another model or check provider settings.",
            ),
          )
        : kind === "model_unavailable"
          ? resolve(
              msg(
                "The selected model is not available for its provider. Choose another model or update the provider.",
              ),
            )
          : kind === "invalid_model_options"
            ? resolve(
                msg(
                  "The selected model options are not supported. Choose another model or reset its options.",
                ),
              )
            : null;
}

export function RoomFoldersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Pick<Room, "id" | "projectId" | "folders" | "mountedFolders" | "isZeroFolder"> & {
    readonly projectBinding?: Room["projectBinding"];
    readonly hostThreadId?: Room["hostThreadId"] | null;
    readonly hasHostThread?: Room["hasHostThread"];
    readonly paused?: boolean;
  };
  readonly canEdit?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canEdit = props.canEdit !== false;
  const bound = roomProjectBinding(props.room) === "project";
  const canChangeAccess = useAtomValue(
    roomEnvironment.setFolderAccess.permissionAtom(props.environmentId),
  );
  const canBind = useAtomValue(roomEnvironment.bindProject.permissionAtom(props.environmentId));
  const setFolderAccess = useAtomCommand(roomEnvironment.setFolderAccess, {
    reportFailure: false,
  });
  const bindProject = useAtomCommand(roomEnvironment.bindProject, { reportFailure: false });
  const stopRoom = useAtomCommand(roomEnvironment.stop, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bindOpen, setBindOpen] = useState(false);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const projects = snapshot?.projects ?? [];
  const roomRunning = props.room.paused === false;
  const rows = roomFolderRows(props.room, projects);
  const scratchWorkspaceRoot = config?.scratchWorkspaceRoot ?? null;
  const activeProjects = projects
    .filter(
      (project) =>
        (project.archivedAt ?? null) === null &&
        !isScratchProject(
          { ...project, workspaceRoot: project.workspaceRoot ?? "" },
          scratchWorkspaceRoot,
        ),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));

  const run = async <A, E>(
    operation: () => Promise<AsyncResult.AsyncResult<A, E>>,
  ): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await operation();
    setBusy(false);
    setError(roomCommandFailure(result));
  };

  return (
    <section
      aria-label={gt`Project`}
      className="flex flex-col gap-2 border-b border-border/60 px-4 py-3"
    >
      <h3 className="font-medium text-sm">
        <T>Project</T>
      </h3>
      {bound ? (
        rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>The bound project is unavailable.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {rows.map((row) => {
              const project = projects.find((candidate) => candidate.id === row.projectId);
              const title = row.title ?? m(msg("Unavailable project"));
              const archived = project?.archivedAt != null;
              return (
                <li key={row.projectId} className="flex min-w-0 items-center gap-1.5 text-xs">
                  <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span
                    className={
                      row.title === null
                        ? "min-w-0 flex-1 truncate text-muted-foreground italic"
                        : "min-w-0 flex-1 truncate"
                    }
                  >
                    {title}
                  </span>
                  {archived ? (
                    <span className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs text-warning-foreground">
                      <T>Archived</T>
                    </span>
                  ) : null}
                  <Select
                    value={row.access}
                    disabled={!canEdit || !canChangeAccess || busy}
                    onValueChange={(value) => {
                      if (value === "read-only" || value === "read-write") {
                        const next: RoomFolderAccessMode = value;
                        void run(() =>
                          setFolderAccess({
                            environmentId: props.environmentId,
                            input: {
                              roomId: props.room.id,
                              projectId: row.projectId,
                              access: next,
                            },
                          }),
                        );
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-auto shrink-0"
                      aria-label={`${m(msg("Project access"))}: ${title}`}
                    >
                      <SelectValue>
                        {row.access === "read-only" ? <T>Read-only</T> : <T>Read-write</T>}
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
                </li>
              );
            })}
          </ul>
        )
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            <T>
              This is a legacy room from the multi-folder era. Its history stays readable; bind it
              to one project to start new work.
            </T>
          </p>
          {rows.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No folders mounted on this legacy room.</T>
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {rows.map((row) => (
                <li key={row.projectId} className="flex min-w-0 items-center gap-1.5 text-xs">
                  <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span
                    className={
                      row.title === null
                        ? "min-w-0 flex-1 truncate text-muted-foreground italic"
                        : "min-w-0 flex-1 truncate"
                    }
                  >
                    {row.title ?? m(msg("Unavailable project"))}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {row.access === "read-only" ? <T>Read-only</T> : <T>Read-write</T>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <SharedTooltipTrigger
            label={
              canEdit
                ? roomRunning
                  ? m(msg("Stop and bind this legacy room to one project."))
                  : m(msg("Bind this legacy room to one project."))
                : m(msg("Restore the room before binding it to a project."))
            }
            render={
              <span className="inline-flex">
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  disabled={!canEdit || !canBind || busy || activeProjects.length === 0}
                  onClick={() => setBindOpen(true)}
                >
                  <LinkIcon aria-hidden />
                  <T>Bind to project</T>
                </Button>
              </span>
            }
          />
        </>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {bindOpen ? (
        <BindProjectDialog
          environmentId={props.environmentId}
          roomId={props.room.id}
          projects={activeProjects}
          existingMounts={props.room.mountedFolders ?? []}
          busy={busy || !canEdit || !canBind}
          roomRunning={roomRunning}
          onClose={() => setBindOpen(false)}
          onSubmit={async (input) => {
            setBusy(true);
            setError(null);
            const stopFailure = roomRunning
              ? roomCommandFailureInfo(
                  await stopRoom({
                    environmentId: props.environmentId,
                    input: { roomId: props.room.id },
                  }),
                )
              : null;
            const failure =
              stopFailure ??
              roomCommandFailureInfo(
                await bindProject({
                  environmentId: props.environmentId,
                  input,
                }),
              );
            setBusy(false);
            if (failure !== null) return failure;
            setBindOpen(false);
            return null;
          }}
        />
      ) : null}
    </section>
  );
}

function BindProjectDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: Room["id"];
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot?: string | undefined;
    readonly archivedAt?: string | null | undefined;
  }>;
  readonly existingMounts: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly access: RoomFolderAccessMode;
  }>;
  readonly busy: boolean;
  readonly roomRunning: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly roomId: Room["id"];
    readonly projectId: ProjectId;
    readonly access: RoomFolderAccessMode;
    readonly modelSelection?: ModelSelection;
  }) => Promise<{ readonly message: string; readonly kind: RoomModelFailureKind | null } | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentSettings(props.environmentId);
  const providersValue = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const providers = providersValue ?? [];
  const providersLoaded = providersValue !== null;
  const [now] = useState(() => Date.now());
  const initialProjectId = props.projects.length === 1 ? String(props.projects[0]!.id) : "";
  const accessForProject = (projectIdValue: string): RoomFolderAccessMode =>
    props.existingMounts.find((mount) => String(mount.projectId) === projectIdValue)?.access ??
    "read-write";
  const [projectId, setProjectId] = useState<string>(initialProjectId);
  const [access, setAccess] = useState<RoomFolderAccessMode>(() =>
    accessForProject(initialProjectId),
  );
  const [modelKey, setModelKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<RoomModelFailureKind | null>(null);
  const selectedProject =
    props.projects.find((project) => String(project.id) === projectId) ?? null;
  const scopedProviders = withWorkspaceProviderModels(providers, selectedProject?.workspaceRoot);
  const resolution = providersLoaded
    ? resolveRoomDefaultModelSelectionResult({
        settings,
        providers,
        projectId: selectedProject?.id ?? null,
        project: selectedProject,
        now,
      })
    : null;
  const projectDefaultSelection = resolution?.selection ?? null;
  const validateModel = createRoomModelValidator({
    settings,
    providers: scopedProviders,
    projectId: selectedProject?.id ?? null,
    project: selectedProject,
  });
  const modelChoices = botModelChoices(
    providerInstanceEntriesFor(scopedProviders, settings, selectedProject?.id ?? null),
  ).filter((choice) => validateModel({ instanceId: choice.instanceId, model: choice.model }).ok);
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
  const validModelKey =
    modelKey.length > 0 && modelChoices.some((choice) => choice.key === modelKey) ? modelKey : "";
  const selectedKey = validModelKey.length > 0 ? validModelKey : projectDefaultKey;
  const selectedChoice = modelChoices.find((choice) => choice.key === selectedKey) ?? null;
  const selectedLabel =
    selectedChoice?.label ??
    (projectDefaultSelection !== null
      ? `${projectDefaultSelection.model} · ${projectDefaultSelection.instanceId}`
      : m(msg("Choose a model")));
  const modelUnavailable =
    providersLoaded && modelChoices.length === 0 && projectDefaultSelection === null;
  const chosenModel =
    validModelKey.length === 0
      ? null
      : (modelChoices.find((choice) => choice.key === validModelKey) ?? null);
  const explicitModelSelection: ModelSelection | null =
    chosenModel === null
      ? null
      : projectDefaultChoice !== null && chosenModel.key === projectDefaultChoice.key
        ? null
        : { instanceId: chosenModel.instanceId, model: chosenModel.model };
  const modelLoading = !providersLoaded;
  const localized = localizedModelFailure(errorKind, m) ?? error;
  const submit = async () => {
    if (selectedProject === null || submitting || props.busy) return;
    setSubmitting(true);
    setError(null);
    setErrorKind(null);
    const failure = await props.onSubmit({
      roomId: props.roomId,
      projectId: selectedProject.id,
      access,
      ...(explicitModelSelection === null ? {} : { modelSelection: explicitModelSelection }),
    });
    setSubmitting(false);
    if (failure !== null) {
      setError(failure.message);
      setErrorKind(failure.kind);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex flex-col gap-4 p-5"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Bind to a project</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Binding creates a real host thread in the project and detaches threads outside it.
                Old messages stay in the room history.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {props.roomRunning ? (
              <p role="status" className="text-muted-foreground text-sm">
                <T>This room is running. Binding stops it first.</T>
              </p>
            ) : null}
            {props.projects.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                <T>No active projects. Create a project first.</T>
              </p>
            ) : (
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Project</T>
                </span>
                <Select
                  value={projectId}
                  disabled={submitting || props.busy}
                  onValueChange={(value) => {
                    if (typeof value === "string") {
                      setProjectId(value);
                      setAccess(accessForProject(value));
                      setModelKey("");
                    }
                  }}
                >
                  <SelectTrigger aria-label={gt`Project`}>
                    <SelectValue>
                      {selectedProject === null ? <T>Choose a project</T> : selectedProject.title}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {props.projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            )}
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Project access</T>
              </span>
              <Select
                value={access}
                disabled={submitting || props.busy}
                onValueChange={(value) => {
                  if (value === "read-only" || value === "read-write") setAccess(value);
                }}
              >
                <SelectTrigger aria-label={gt`Project access`}>
                  <SelectValue>
                    {access === "read-only" ? <T>Read-only</T> : <T>Read-write</T>}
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
                <Select
                  value={selectedKey}
                  disabled={submitting || props.busy}
                  onValueChange={(value) => {
                    if (typeof value === "string") setModelKey(value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Default model`}>
                    <SelectValue>{selectedLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {modelChoices.map((choice) => (
                      <SelectItem key={choice.key} value={choice.key}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
              <span className="text-muted-foreground text-xs">
                <T>Used only when binding needs to create a new host thread.</T>
              </span>
            </label>
            {localized === null ? null : (
              <p role="alert" className="text-destructive text-xs">
                {localized}
                {errorKind === "default_model_missing" ||
                errorKind === "provider_disabled" ||
                errorKind === "provider_unavailable" ||
                errorKind === "model_unavailable" ? (
                  <>
                    {" "}
                    <Link
                      to="/settings/threads"
                      hash="default-model"
                      className="text-primary hover:underline"
                    >
                      <T>Open default model settings</T>
                    </Link>
                  </>
                ) : null}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => props.onClose()}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={
                submitting ||
                props.busy ||
                selectedProject === null ||
                props.projects.length === 0 ||
                modelUnavailable
              }
            >
              {props.roomRunning ? <T>Stop and bind</T> : <T>Bind project</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
