/**
 * 职责：手机端「新建群聊」表单：名称、单个绑定项目（可选内联新建）与访问权限、要加入的模板、可选模型。
 * 边界：先 rooms.create（传 projectId 和唯一 mount；服务端创建真实宿主线程并解析默认模型），再逐个 rooms.instantiateMember；不在本地拼房间。
 * 核心不变量：房间必须绑定一个 active 项目，不再允许 0 目录创建；房间建成后即使有模板实例化失败也打开它。
 */
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  type BotTemplateId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RoomFolderAccessMode,
  type RoomId,
} from "@n9tools/contracts";
import { roomModelFailureKind } from "@n9tools/client-runtime/state/rooms";
import { isScratchProject } from "@n9tools/client-runtime/state/projects";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { groupByProvider } from "../../lib/modelOptions";
import { serverEnvironment } from "../../state/server";
import { providerWorkspaceSnapshotsRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { environmentSnapshotAtom } from "../../state/shell";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { roomFormModelField, roomFormModelState } from "./newRoomForm.logic";
import { botTemplateEnvironment, roomEnvironment } from "./roomAtoms";

interface CreatedProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot?: string | undefined;
}

export function NewRoomForm(props: {
  readonly environmentId: EnvironmentId;
  readonly onCancel: () => void;
  /** The room exists; `failedBots` names templates that could not join. */
  readonly onCreated: (roomId: RoomId, failedBots: ReadonlyArray<string>) => void;
}) {
  const m = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const scratchWorkspaceRoot = config?.scratchWorkspaceRoot ?? null;
  const snapshotProjects = (snapshot?.projects ?? []).filter(
    (project) =>
      (project.archivedAt ?? null) === null &&
      !isScratchProject(
        { ...project, workspaceRoot: project.workspaceRoot ?? "" },
        scratchWorkspaceRoot,
      ),
  );
  const templates =
    AsyncResult.getOrElse(
      useAtomValue(botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} })),
      () => null,
    )?.templates ?? [];
  const activeTemplates = templates.filter((template) => template.status === "active");
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const canCreateProject = useAtomValue(
    projectEnvironment.createNew.permissionAtom(props.environmentId),
  );
  const instantiateMember = useAtomCommand(roomEnvironment.instantiateMember, {
    reportFailure: false,
  });
  const [name, setName] = useState("");
  const [chosenProjectId, setChosenProjectId] = useState<ProjectId | null>(null);
  const [access, setAccess] = useState<RoomFolderAccessMode>("read-write");
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [createdProjects, setCreatedProjects] = useState<ReadonlyArray<CreatedProject>>([]);
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [templateIds, setTemplateIds] = useState<ReadonlySet<BotTemplateId>>(new Set());
  const [selectedModel, setSelectedModel] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    readonly message: string;
    readonly showModelSettings: boolean;
  } | null>(null);
  const projectsById = new Map<ProjectId, (typeof snapshotProjects)[number] | CreatedProject>();
  for (const project of snapshotProjects) projectsById.set(project.id, project);
  for (const project of createdProjects) {
    if (!projectsById.has(project.id)) projectsById.set(project.id, project);
  }
  const projects = [...projectsById.values()].sort((left, right) =>
    left.title.localeCompare(right.title),
  );
  const activeIds = new Set(projects.map((project) => project.id));
  const primaryProjectId =
    chosenProjectId !== null && activeIds.has(chosenProjectId)
      ? chosenProjectId
      : projects.length === 1
        ? (projects[0]!.id ?? null)
        : null;
  const primaryProject =
    primaryProjectId === null
      ? null
      : (projects.find((project) => project.id === primaryProjectId) ?? null);
  const showProjectForm = creatingProject || projects.length === 0;
  const canCreate =
    !busy &&
    name.trim().length > 0 &&
    primaryProjectId !== null &&
    !creatingProject &&
    projects.length > 0;
  const workspaceSnapshotsEnabled =
    config?.environment?.capabilities?.providerWorkspaceSnapshotsOnDemand === true &&
    primaryProject?.workspaceRoot !== undefined;
  const workspaceScanning = useAtomValue(
    providerWorkspaceSnapshotsRefresh({
      environmentId: props.environmentId,
      cwd: workspaceSnapshotsEnabled ? primaryProject.workspaceRoot : null,
      instanceIds: workspaceSnapshotsEnabled
        ? config.providers
            .filter(
              (provider) =>
                provider.enabled &&
                provider.installed &&
                provider.auth.status !== "unauthenticated" &&
                provider.availability !== "unavailable",
            )
            .map((provider) => provider.instanceId)
        : [],
    }),
  );
  const modelState = roomFormModelState(config, primaryProject, selectedModel, {
    workspaceScanning,
  });
  const menuOptions = modelState.options;
  const selectedKey = modelState.selectedOption?.key ?? null;
  const defaultOptionKey = modelState.defaultOption?.key ?? null;
  const usingDefault =
    modelState.defaultSelection !== null &&
    (selectedKey === null || selectedKey === defaultOptionKey);
  const selectedModelLabel = usingDefault
    ? (modelState.defaultOption?.label ??
      (modelState.defaultSelection !== null
        ? `${modelState.defaultSelection.model} · ${modelState.defaultSelection.instanceId}`
        : m(msg("Choose a model"))))
    : (modelState.selectedOption?.label ?? m(msg("Choose a model")));
  const modelActions: MenuAction[] = [
    ...(menuOptions.length === 0 || modelState.defaultSelection === null
      ? []
      : [
          {
            id: "__room_default__",
            title: m(msg("Use project default")),
            state: usingDefault ? ("on" as const) : ("off" as const),
          },
        ]),
    ...groupByProvider(menuOptions).map((group) => ({
      id: group.providerKey,
      title: group.providerLabel,
      subactions: group.models.map((option) => ({
        id: option.key,
        title: option.label,
        state:
          !usingDefault && option.key === modelState.selectedOption?.key
            ? ("on" as const)
            : ("off" as const),
      })),
    })),
  ];

  const submitProject = async () => {
    const projectName = newProjectName.trim();
    if (projectName.length === 0 || projectBusy || !canCreateProject) return;
    setProjectBusy(true);
    setProjectError(null);
    const result = await createProject({
      environmentId: props.environmentId,
      input: { name: projectName },
    });
    setProjectBusy(false);
    if (result._tag !== "Success") {
      const failure = Cause.squash(result.cause);
      setProjectError(errorDisplayMessage(failure, m) ?? m(msg("The room request failed.")));
      return;
    }
    const { projectId: createdId, workspaceRoot } = result.value;
    setCreatedProjects((current) => [
      ...current.filter((project) => project.id !== createdId),
      { id: createdId, title: projectName, workspaceRoot },
    ]);
    setChosenProjectId(createdId);
    setCreatingProject(false);
    setNewProjectName("");
  };
  const toggleTemplate = (templateId: BotTemplateId) =>
    setTemplateIds((current) => {
      const next = new Set(current);
      if (next.has(templateId)) next.delete(templateId);
      else next.add(templateId);
      return next;
    });

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    if (primaryProjectId === null) return;
    const created = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        projectId: primaryProjectId,
        mountedFolders: [{ projectId: primaryProjectId, access }],
        replyPolicy: "mentions",
        handoffLimit: ROOM_DEFAULT_HANDOFF_LIMIT,
        ...roomFormModelField(modelState.explicitSelection),
      },
    });
    if (created._tag !== "Success") {
      setBusy(false);
      const failure = Cause.squash(created.cause);
      const kind = roomModelFailureKind(failure);
      const localized =
        kind === "default_model_missing"
          ? m(msg("Choose a default model in Settings before creating a room in this folder."))
          : kind === "provider_disabled"
            ? m(
                msg(
                  "The selected provider is disabled for this project. Choose another model or update its project settings.",
                ),
              )
            : kind === "provider_unavailable"
              ? m(
                  msg(
                    "The selected provider is unavailable. Choose another model or check provider settings.",
                  ),
                )
              : kind === "model_unavailable"
                ? m(
                    msg(
                      "The selected model is not available for its provider. Choose another model or update the provider.",
                    ),
                  )
                : kind === "invalid_model_options"
                  ? m(
                      msg(
                        "The selected model options are not supported. Choose another model or reset its options.",
                      ),
                    )
                  : null;
      setError({
        message: localized ?? errorDisplayMessage(failure, m) ?? m(msg("The room request failed.")),
        showModelSettings: kind !== null && kind !== "invalid_model_options",
      });
      return;
    }
    const roomId = created.value.room.id;
    const failedBots: Array<string> = [];
    for (const template of activeTemplates.filter((entry) => templateIds.has(entry.templateId))) {
      const joined = await instantiateMember({
        environmentId: props.environmentId,
        input: { roomId, templateId: template.templateId },
      });
      if (joined._tag !== "Success") failedBots.push(template.name);
    }
    setBusy(false);
    props.onCreated(roomId, failedBots);
  };

  return (
    <View className="mx-5 my-3 gap-3 rounded-2xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-n9-medium text-sm text-foreground">{m(msg("New room"))}</Text>
      <TextInput value={name} onChangeText={setName} placeholder={m(msg("Name"))} autoFocus />
      <View className="gap-1">
        <Text className="text-xs text-foreground-secondary">{m(msg("Project"))}</Text>
        {showProjectForm ? (
          <View className="gap-2 rounded-xl border border-border-subtle bg-subtle/40 p-2.5">
            {projects.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg("No active projects. Create one to host this room."))}
              </Text>
            ) : null}
            <TextInput
              value={newProjectName}
              onChangeText={setNewProjectName}
              placeholder={m(msg("New project name"))}
            />
            <View className="flex-row items-center gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={m(msg("Create project"))}
                accessibilityState={{
                  disabled: projectBusy || !canCreateProject || newProjectName.trim().length === 0,
                }}
                disabled={projectBusy || !canCreateProject || newProjectName.trim().length === 0}
                onPress={() => void submitProject()}
                className={cn(
                  "rounded-full bg-primary px-3 py-1.5",
                  projectBusy || !canCreateProject || newProjectName.trim().length === 0
                    ? "opacity-50"
                    : "",
                )}
              >
                <Text className="font-n9-medium text-xs text-primary-foreground">
                  {m(msg("Create project"))}
                </Text>
              </Pressable>
              {projects.length === 0 ? null : (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setProjectError(null);
                    setCreatingProject(false);
                    setNewProjectName("");
                  }}
                >
                  <Text className="text-xs text-foreground-secondary">
                    {m(msg("Use existing project"))}
                  </Text>
                </Pressable>
              )}
            </View>
            {projectError === null ? null : (
              <Text className="text-xs text-danger-foreground">{projectError}</Text>
            )}
          </View>
        ) : (
          <View className="gap-2">
            <View className="flex-row flex-wrap gap-1.5">
              {projects.map((project) => {
                const selected = project.id === primaryProjectId;
                return (
                  <Pressable
                    key={project.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => setChosenProjectId(project.id)}
                    className={cn(
                      "rounded-full px-3 py-1.5",
                      selected ? "bg-primary" : "bg-subtle",
                    )}
                  >
                    <Text
                      className={cn(
                        "font-n9-medium text-xs",
                        selected ? "text-primary-foreground" : "text-foreground-secondary",
                      )}
                    >
                      {project.title}
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setProjectError(null);
                  setCreatingProject(true);
                }}
                className="rounded-full bg-subtle px-3 py-1.5"
              >
                <Text className="text-xs text-foreground-secondary">{m(msg("New project"))}</Text>
              </Pressable>
            </View>
            {primaryProjectId === null ? null : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={m(msg("Project access"))}
                onPress={() =>
                  setAccess((current) => (current === "read-only" ? "read-write" : "read-only"))
                }
                className="self-start rounded-full bg-subtle px-2.5 py-1"
              >
                <Text className="text-xs text-foreground-secondary">
                  {access === "read-only" ? m(msg("Read-only")) : m(msg("Read-write"))}
                </Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
      <View className="gap-1">
        <Text className="text-xs text-foreground-secondary">{m(msg("Default model"))}</Text>
        {modelState.status === "loading" ? (
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">{m(msg("Loading models…"))}</Text>
          </View>
        ) : menuOptions.length === 0 ? (
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">{m(msg("No model available"))}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={m(msg("Manage providers"))}
              onPress={() => navigation.navigate("SettingsProviderAccounts")}
            >
              <Text className="text-xs text-primary">{m(msg("Manage providers"))}</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={m(msg("Default model"))}
              actions={modelActions}
              onPressAction={({ nativeEvent }) => {
                const id = nativeEvent.event;
                if (id === "__room_default__") {
                  setSelectedModel(null);
                  return;
                }
                const option = menuOptions.find((candidate) => candidate.key === id);
                if (option !== undefined) setSelectedModel(option.selection);
              }}
            >
              <View className="flex-row items-center justify-between rounded-xl border border-border-subtle bg-subtle px-3 py-2">
                <Text className="text-sm text-foreground">{selectedModelLabel}</Text>
                <Text className="text-xs text-foreground-muted">▾</Text>
              </View>
            </Menu>
            <Text className="text-xs text-foreground-muted">
              {m(msg("Used by the room's host thread in the selected project."))}
            </Text>
          </>
        )}
      </View>
      {activeTemplates.length === 0 ? null : (
        <View className="gap-1">
          <Text className="text-xs text-foreground-secondary">{m(msg("Bot templates"))}</Text>
          <View className="flex-row flex-wrap gap-1.5">
            {activeTemplates.map((template) => {
              const on = templateIds.has(template.templateId);
              return (
                <Pressable
                  key={template.templateId}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  onPress={() => toggleTemplate(template.templateId)}
                  className={cn("rounded-full px-3 py-1.5", on ? "bg-primary" : "bg-subtle")}
                >
                  <Text
                    className={cn(
                      "font-n9-medium text-xs",
                      on ? "text-primary-foreground" : "text-foreground-secondary",
                    )}
                  >
                    {template.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}
      {error === null ? null : (
        <View className="gap-1">
          <Text className="text-xs text-danger-foreground">{error.message}</Text>
          {error.showModelSettings ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={m(msg("Open provider settings"))}
              onPress={() => navigation.navigate("SettingsProviderAccounts")}
            >
              <Text className="text-xs text-primary">{m(msg("Open provider settings"))}</Text>
            </Pressable>
          ) : null}
        </View>
      )}
      <View className="flex-row items-center justify-end gap-3">
        <Pressable accessibilityRole="button" onPress={props.onCancel} disabled={busy}>
          <Text className="text-sm text-foreground-secondary">{m(msg("Cancel"))}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !canCreate || busy }}
          disabled={!canCreate || busy}
          onPress={() => void submit()}
          className={cn(
            "rounded-full bg-primary px-4 py-2",
            !canCreate || busy ? "opacity-50" : "",
          )}
        >
          <Text className="font-n9-medium text-sm text-primary-foreground">{m(msg("Create"))}</Text>
        </Pressable>
      </View>
    </View>
  );
}
