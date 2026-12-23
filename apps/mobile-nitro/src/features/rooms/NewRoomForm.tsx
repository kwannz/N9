/**
 * 职责：Nitro 端「新建群聊」表单：名称、单个绑定项目（可选内联新建）与访问权限、要加入的模板、可选模型。
 * 边界：先 rooms.create（传 projectId 和唯一 mount；服务端创建真实宿主线程并解析默认模型），再逐个 rooms.instantiateMember；不在本地拼房间。
 * 核心不变量：房间必须绑定一个 active 项目，不再允许 0 目录创建；房间建成后即使有模板实例化失败也打开它。
 */
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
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
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { environmentSnapshotAtom } from "../../state/environments.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { serverEnvironment } from "../../state/server.ts";
import { providerWorkspaceSnapshotsRefresh } from "../../state/providerWorkspace.ts";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import { Button } from "../../ui/Button.tsx";
import { roomFormModelField, roomFormModelState, roomModelMenuItems } from "./newRoomForm.logic.ts";
import { botTemplateEnvironment, roomEnvironment } from "./roomAtoms.ts";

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
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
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
  const canCreateProject = useAtomValue(
    projectEnvironment.createNew.permissionAtom(props.environmentId),
  );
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
  const projects = [...projectsById.values()].toSorted((left, right) =>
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
  const modelMenuItems = roomModelMenuItems({
    options: menuOptions,
    selectedKey,
    defaultOptionKey,
    defaultSelectionExists: modelState.defaultSelection !== null,
    defaultGroup: m(msg("Default")),
    defaultLabel: m(msg("Use project default")),
  });

  const submitProject = async () => {
    const projectName = newProjectName.trim();
    if (projectName.length === 0 || projectBusy || !canCreateProject) return;
    setProjectBusy(true);
    setProjectError(null);
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.createNew, {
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
    if (!canCreate || busy) return;
    setBusy(true);
    setError(null);
    if (primaryProjectId === null) return;
    const created = await runAtomCommand(appAtomRegistry, roomEnvironment.create, {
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
      const joined = await runAtomCommand(appAtomRegistry, roomEnvironment.instantiateMember, {
        environmentId: props.environmentId,
        input: { roomId, templateId: template.templateId },
      });
      if (joined._tag !== "Success") failedBots.push(template.name);
    }
    setBusy(false);
    props.onCreated(roomId, failedBots);
  };

  return (
    <View
      layout={{ gap: 12, padding: 12, marginLeft: 20, marginRight: 20, marginBottom: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
        {m(msg("New room"))}
      </Text>
      <TextInput
        placeholder={m(msg("Name"))}
        onTextChanged={(change) => setName(change.text)}
        layout={{ minHeight: 40 }}
      />
      <View layout={{ gap: 4 }}>
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("Project"))}
        </Text>
        {showProjectForm ? (
          <View
            layout={{ gap: 8, padding: 10 }}
            style={{ background: theme.subtle, cornerRadius: 12 }}
          >
            {projects.length === 0 ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg("No active projects. Create one to host this room."))}
              </Text>
            ) : null}
            <TextInput
              placeholder={m(msg("New project name"))}
              onTextChanged={(change) => setNewProjectName(change.text)}
            />
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Button
                compact
                tone="primary"
                label={m(msg("Create project"))}
                onPress={() => void submitProject()}
                disabled={projectBusy || !canCreateProject || newProjectName.trim().length === 0}
              />
              {projects.length === 0 ? null : (
                <Button
                  compact
                  label={m(msg("Use existing project"))}
                  onPress={() => {
                    setProjectError(null);
                    setCreatingProject(false);
                    setNewProjectName("");
                  }}
                />
              )}
            </View>
            {projectError === null ? null : (
              <Text fontSize={11} color={theme.danger} numberOfLines={0}>
                {projectError}
              </Text>
            )}
          </View>
        ) : (
          <View layout={{ gap: 6 }}>
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {projects.map((project) => {
                const selected = project.id === primaryProjectId;
                return (
                  <Pressable
                    key={project.id}
                    onPress={() => setChosenProjectId(project.id)}
                    layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
                    style={{
                      background: selected ? theme.primary : theme.subtle,
                      cornerRadius: 12,
                    }}
                  >
                    <Text
                      fontSize={13}
                      fontWeight="medium"
                      color={selected ? theme.primaryForeground : theme.secondary}
                    >
                      {project.title}
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable
                onPress={() => {
                  setProjectError(null);
                  setCreatingProject(true);
                }}
                layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
                style={{ background: theme.subtle, cornerRadius: 12 }}
              >
                <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
                  {m(msg("New project"))}
                </Text>
              </Pressable>
            </View>
            {primaryProjectId === null ? null : (
              <Pressable
                onPress={() =>
                  setAccess((current) => (current === "read-only" ? "read-write" : "read-only"))
                }
                layout={{
                  alignSelf: "flex-start",
                  paddingLeft: 6,
                  paddingRight: 6,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
                style={{ background: theme.subtle, cornerRadius: 10 }}
              >
                <Text fontSize={11} color={theme.muted}>
                  {access === "read-only" ? m(msg("Read-only")) : m(msg("Read-write"))}
                </Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
      <View layout={{ gap: 4 }}>
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("Default model"))}
        </Text>
        {modelState.status === "loading" ? (
          <View layout={{ gap: 4 }}>
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(msg("Loading models…"))}
            </Text>
          </View>
        ) : menuOptions.length === 0 ? (
          <View layout={{ gap: 4 }}>
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(msg("No model available"))}
            </Text>
            <Pressable
              onPress={() => navigation.navigate("Providers")}
              layout={{ alignSelf: "flex-start" }}
            >
              <Text fontSize={12} color={theme.primaryText}>
                {m(msg("Manage providers"))}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <FilterMenuChip
              label={selectedModelLabel}
              accessibilityTitle={m(msg("Default model"))}
              items={modelMenuItems}
              onSelect={(id) => {
                if (id === "__room_default__") {
                  setSelectedModel(null);
                  return;
                }
                const option = menuOptions.find((candidate) => candidate.key === id);
                if (option !== undefined) setSelectedModel(option.selection);
              }}
            />
            <Text fontSize={11} color={theme.muted} numberOfLines={0}>
              {m(msg("Used by the room's host thread in the selected project."))}
            </Text>
          </>
        )}
      </View>
      {activeTemplates.length === 0 ? null : (
        <View layout={{ gap: 4 }}>
          <Text fontSize={12} color={theme.secondary}>
            {m(msg("Bot templates"))}
          </Text>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {activeTemplates.map((template) => {
              const on = templateIds.has(template.templateId);
              return (
                <Pressable
                  key={template.templateId}
                  onPress={() => toggleTemplate(template.templateId)}
                  layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
                  style={{
                    background: on ? theme.primary : theme.subtle,
                    cornerRadius: 12,
                  }}
                >
                  <Text
                    fontSize={13}
                    fontWeight="medium"
                    color={on ? theme.primaryForeground : theme.secondary}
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
        <View layout={{ gap: 4 }}>
          <Text fontSize={12} color={theme.danger} numberOfLines={0}>
            {error.message}
          </Text>
          {error.showModelSettings ? (
            <Pressable
              onPress={() => navigation.navigate("Providers")}
              layout={{ alignSelf: "flex-start" }}
            >
              <Text fontSize={12} color={theme.primaryText}>
                {m(msg("Open provider settings"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}
      <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Button compact label={m(msg("Cancel"))} onPress={props.onCancel} disabled={busy} />
        <Button
          compact
          tone="primary"
          label={m(msg("Create"))}
          onPress={() => void submit()}
          disabled={!canCreate || busy}
        />
      </View>
    </View>
  );
}
