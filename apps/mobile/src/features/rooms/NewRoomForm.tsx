/**
 * 职责：手机端「新建群聊」表单：名称、0/1/N 个项目目录及每目录 read-only / read-write 权限、要加入的模板、可选模型。
 * 边界：先 rooms.create（不带 hostThreadId；服务端仅在挂载目录时创建宿主线程并解析默认模型），再逐个 rooms.instantiateMember；不在本地拼房间。
 * 核心不变量：允许 0 目录纯群聊且绝不回退 projects[0] 或 "__chat__"；房间建成后即使有模板实例化失败也打开它。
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
import { useAtomCommand } from "../../state/use-atom-command";
import { roomFormModelField, roomFormModelState } from "./newRoomForm.logic";
import { botTemplateEnvironment, roomEnvironment } from "./roomAtoms";

interface FolderSelection {
  readonly projectId: ProjectId;
  readonly access: RoomFolderAccessMode;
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
  const projects = (snapshot?.projects ?? []).filter(
    (project) => (project.archivedAt ?? null) === null,
  );
  const templates =
    AsyncResult.getOrElse(
      useAtomValue(botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} })),
      () => null,
    )?.templates ?? [];
  const activeTemplates = templates.filter((template) => template.status === "active");
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const instantiateMember = useAtomCommand(roomEnvironment.instantiateMember, {
    reportFailure: false,
  });
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<ReadonlyArray<FolderSelection>>([]);
  const [templateIds, setTemplateIds] = useState<ReadonlySet<BotTemplateId>>(new Set());
  const [selectedModel, setSelectedModel] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    readonly message: string;
    readonly showModelSettings: boolean;
  } | null>(null);
  const canCreate = !busy && name.trim().length > 0;
  const primaryProjectId = folders[0]?.projectId ?? null;
  const primaryProject =
    primaryProjectId === null
      ? null
      : (snapshot?.projects.find((project) => project.id === primaryProjectId) ?? null);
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

  const toggleFolder = (projectId: ProjectId) => {
    setFolders((current) =>
      current.some((folder) => folder.projectId === projectId)
        ? current.filter((folder) => folder.projectId !== projectId)
        : [...current, { projectId, access: "read-write" }],
    );
  };
  const toggleAccess = (projectId: ProjectId) =>
    setFolders((current) =>
      current.map((folder) =>
        folder.projectId === projectId
          ? { ...folder, access: folder.access === "read-only" ? "read-write" : "read-only" }
          : folder,
      ),
    );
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
    const created = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        mountedFolders: folders.map(({ projectId, access }) => ({ projectId, access })),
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
        <Text className="text-xs text-foreground-secondary">{m(msg("Folders (optional)"))}</Text>
        {projects.length === 0 ? (
          <Text className="text-xs text-foreground-muted">
            {m(msg("No projects available. You can still create a chat-only room."))}
          </Text>
        ) : (
          <View className="flex-row flex-wrap gap-1.5">
            {projects.map((project) => {
              const selected = folders.find((folder) => folder.projectId === project.id);
              return (
                <View key={project.id} className="flex-row items-center gap-2">
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: selected !== undefined }}
                    onPress={() => toggleFolder(project.id)}
                    className={cn(
                      "rounded-full px-3 py-1.5",
                      selected !== undefined ? "bg-primary" : "bg-subtle",
                    )}
                  >
                    <Text
                      className={cn(
                        "font-n9-medium text-xs",
                        selected !== undefined
                          ? "text-primary-foreground"
                          : "text-foreground-secondary",
                      )}
                    >
                      {project.title}
                    </Text>
                  </Pressable>
                  {selected === undefined ? null : (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={m(msg("Folder access"))}
                      onPress={() => toggleAccess(project.id)}
                      className="rounded-full bg-subtle px-2.5 py-1"
                    >
                      <Text className="text-xs text-foreground-secondary">
                        {selected.access === "read-only"
                          ? m(msg("Read-only"))
                          : m(msg("Read-write"))}
                      </Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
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
              {m(
                msg(
                  "Used by the room's host thread when folders are mounted. 0-folder chat rooms need no model.",
                ),
              )}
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
