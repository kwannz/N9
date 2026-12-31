// 职责：右侧面板内嵌的 N9 Bots 侧聊天框：房间切换、全屏入口、新建群聊引导卡与紧凑 RoomView。
// 边界：只消费 rooms 读模型、create 命令、botTemplates.list 与 rooms.instantiateMember；宿主线程固定为当前右侧面板所属 threadRef。
// 不变量：无房间或点击新建时展示模板引导卡；创建时先 create 再逐个 instantiateMember（省略版本时由服务端解析模板头版本）。
import { activeBotTemplates } from "@n9tools/client-runtime/state/bot-templates";
import { scopedThreadKey } from "@n9tools/client-runtime/environment";
import {
  partitionArchivedRooms,
  roomMemberThreadIds,
  roomMountedFolders,
} from "@n9tools/client-runtime/state/rooms";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  roomProjectBinding,
  type RoomId,
  type RoomSummary,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, BotIcon, PlusIcon, UserPlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { formatModelSelectionLabel } from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { useQuietThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRightPanelStore } from "../../rightPanelStore";
import { OrcaGroupChatPane } from "../bot-workbench/OrcaGroupChatPane";
import { AddMemberDialog } from "../rooms/AddMemberDialog";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { botTemplateEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { roomCommandFailure } from "../rooms/roomCommandResult";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  botModelChoices,
  defaultSelectedBotIds,
  findBotModelChoiceForSelection,
  pickHostThreadRoom,
  preferredRoomIdForThread,
  rememberDisplayedRoomMembers,
  rememberPreferredRoom,
} from "./threadN9BotsPanel.logic";

export function ThreadN9BotsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const threadKey = scopedThreadKey(threadRef);
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const roomsLabsEnabled = useRoomsLabsEnabled();
  const shell = useQuietThreadShell(threadRef);
  const snapshot = useAtomValue(environmentSnapshotAtom(threadRef.environmentId));
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const rawProviders =
    useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId)) ?? [];
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(threadRef.environmentId));
  const canInstantiate = useAtomValue(
    roomEnvironment.instantiateMember.permissionAtom(threadRef.environmentId),
  );
  const createRoom = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const instantiateMember = useAtomCommand(roomEnvironment.instantiateMember, {
    reportFailure: false,
  });
  const listQuery = useEnvironmentQuery(
    roomsLabsEnabled
      ? roomEnvironment.list({ environmentId: threadRef.environmentId, input: {} })
      : null,
  );
  const [selection, setSelection] = useState<{
    readonly threadKey: string;
    readonly roomId: RoomId | null;
    readonly creating: boolean;
  }>({ threadKey, roomId: null, creating: false });
  const [createdRoom, setCreatedRoom] = useState<{
    readonly threadKey: string;
    readonly summary: RoomSummary;
  } | null>(null);
  const [botOverridesState, setBotOverridesState] = useState<{
    readonly threadKey: string;
    readonly overrides: Readonly<Record<string, boolean>>;
  }>({ threadKey, overrides: {} });
  const [modelOverridesState, setModelOverridesState] = useState<{
    readonly threadKey: string;
    readonly byBotId: Readonly<Record<string, string>>;
  }>({ threadKey, byBotId: {} });
  const [roomNameState, setRoomNameState] = useState<{
    readonly threadKey: string;
    readonly value: string;
  }>({ threadKey, value: "" });
  const [addingMemberRoomId, setAddingMemberRoomId] = useState<RoomId | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);

  const selectedRoomId = selection.threadKey === threadKey ? selection.roomId : null;
  const creating = selection.threadKey === threadKey ? selection.creating : false;
  const projectId = shell?.projectId ?? null;
  const projectWorkspaceRoot =
    projectId === null
      ? undefined
      : snapshot?.projects.find((project) => project.id === projectId)?.workspaceRoot;
  const providers = withWorkspaceProviderModels(rawProviders, projectWorkspaceRoot);
  const allRooms = listQuery.data?.rooms ?? [];
  const fallbackRoom =
    createdRoom !== null &&
    createdRoom.threadKey === threadKey &&
    !allRooms.some((summary) => summary.room.id === createdRoom.summary.room.id)
      ? createdRoom.summary
      : null;
  const availableRooms = fallbackRoom === null ? allRooms : [fallbackRoom, ...allRooms];
  const threadRooms = partitionArchivedRooms(
    availableRooms.filter(
      (summary) =>
        (projectId !== null &&
          roomMountedFolders(summary.room).some((folder) => folder.projectId === projectId)) ||
        summary.room.hostThreadId === threadRef.threadId ||
        summary.members.some((member) => roomMemberThreadIds(member).includes(threadRef.threadId)),
    ),
  );
  // Active rooms first, so an archived room is only picked when the thread has nothing live.
  const projectRooms = [...threadRooms.active, ...threadRooms.archived];
  const hostRoom = pickHostThreadRoom(projectRooms, threadRef, preferredRoomIdForThread(threadKey));
  const selectedRoom =
    selectedRoomId === null
      ? null
      : (projectRooms.find((summary) => summary.room.id === selectedRoomId) ?? null);
  const activeRoom = selectedRoom ?? hostRoom;
  const activeRoomBound = activeRoom !== null && roomProjectBinding(activeRoom.room) === "project";
  const addingMember = activeRoom !== null && addingMemberRoomId === activeRoom.room.id;
  const roomsResolved = listQuery.data !== null;
  const firstLoadFailed = listQuery.error !== null && !roomsResolved;
  const listLoading = !creating && !roomsResolved && listQuery.error === null;
  const showCard = creating || (roomsResolved && activeRoom === null);
  const templatesQuery = useEnvironmentQuery(
    roomsLabsEnabled && showCard && roomsResolved
      ? botTemplateEnvironment.list({ environmentId: threadRef.environmentId, input: {} })
      : null,
  );
  const templates = activeBotTemplates(templatesQuery.data?.templates ?? []);
  const modelChoices = botModelChoices(providers, settings, {
    projectId,
    includeProjectEnabledInstances: true,
  });
  const botOverrides = botOverridesState.threadKey === threadKey ? botOverridesState.overrides : {};
  const modelOverrides =
    modelOverridesState.threadKey === threadKey ? modelOverridesState.byBotId : {};
  const roomName = roomNameState.threadKey === threadKey ? roomNameState.value : "";
  const templateChoices = templates.map((template) => ({
    id: template.templateId,
    name: template.name,
  }));
  const defaultChecked = defaultSelectedBotIds(templateChoices);
  const isChecked = (templateId: string) =>
    botOverrides[templateId] ?? defaultChecked.has(templateId);
  const checkedTemplates = templates.filter((template) => isChecked(template.templateId));
  const productName = messages(msg("N9 Bots"));
  const defaultRoomName = shell === null ? productName : `${shell.title} · ${productName}`;
  const roomNameValue = roomName.trim().length > 0 ? roomName.trim() : defaultRoomName;
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- mirrors the visible room's members for read-only toast suppression outside React
  useEffect(() => {
    rememberDisplayedRoomMembers(
      threadKey,
      activeRoom === null
        ? null
        : activeRoom.members.flatMap((member) => roomMemberThreadIds(member)),
    );
    return () => rememberDisplayedRoomMembers(threadKey, null);
  }, [threadKey, activeRoom]);

  const updateSelection = (patch: Partial<{ roomId: RoomId | null; creating: boolean }>) =>
    setSelection((current) => {
      const base =
        current.threadKey === threadKey
          ? current
          : { threadKey, roomId: null as RoomId | null, creating: false };
      return { ...base, ...patch };
    });

  const openFullPage = () => {
    void navigate({
      to: "/rooms",
      search: {
        env: threadRef.environmentId as string,
        ...(activeRoom === null ? {} : { room: activeRoom.room.id as string }),
      },
    });
  };

  const createGroupChat = async () => {
    if (
      !roomsLabsEnabled ||
      shell === null ||
      submitting ||
      checkedTemplates.length === 0 ||
      modelChoices.length === 0 ||
      !canCreate ||
      !canInstantiate
    )
      return;
    setSubmitting(true);
    setCardError(null);
    const created = await createRoom({
      environmentId: threadRef.environmentId,
      input: {
        name: roomNameValue,
        projectId: shell.projectId,
        hostThreadId: threadRef.threadId,
        replyPolicy: "mentions",
        handoffLimit: ROOM_DEFAULT_HANDOFF_LIMIT,
        hostName: shell.title,
      },
    });
    const createdFailure = roomCommandFailure(created);
    if (createdFailure !== null || created._tag !== "Success") {
      setSubmitting(false);
      setCardError(createdFailure);
      return;
    }
    const roomId = created.value.room.id;
    setCreatedRoom({ threadKey, summary: created.value });
    rememberPreferredRoom(threadKey, roomId);
    const failures: Array<string> = [];
    for (const template of checkedTemplates) {
      const overrideKey = modelOverrides[template.templateId];
      const selectedChoice =
        overrideKey === undefined
          ? null
          : (modelChoices.find((choice) => choice.key === overrideKey) ?? null);
      const added = await instantiateMember({
        environmentId: threadRef.environmentId,
        input: {
          roomId,
          templateId: template.templateId,
          ...(selectedChoice === null
            ? {}
            : {
                overrides: {
                  defaultModel: {
                    mode: "override" as const,
                    value: {
                      instanceId: selectedChoice.instanceId,
                      model: selectedChoice.model,
                    },
                  },
                },
              }),
        },
      });
      const failure = roomCommandFailure(added);
      if (failure !== null) failures.push(`${template.name}: ${failure}`);
    }
    setSubmitting(false);
    updateSelection({ roomId, creating: false });
    setRoomNameState({ threadKey, value: "" });
    listQuery.refresh();
    if (failures.length > 0) setCardError(failures.join(" · "));
  };

  if (!roomsLabsEnabled) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-background p-6 text-center">
        <h2 className="font-semibold text-sm">
          <T>N9 Bots are off</T>
        </h2>
        <p className="text-muted-foreground text-xs">
          <T>Turn on N9 Bots in Labs to use the N9 Bots side chat.</T>
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {projectRooms.length > 1 ? (
            <Select
              value={activeRoom?.room.id ?? ""}
              onValueChange={(value) => {
                if (typeof value !== "string" || value.length === 0) return;
                setAddingMemberRoomId(null);
                rememberPreferredRoom(threadKey, value);
                updateSelection({ roomId: value as RoomId, creating: false });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-0 max-w-56"
                aria-label={gt`N9 Bots room`}
              >
                <SelectValue>{activeRoom?.room.name ?? productName}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {projectRooms.map((summary) => (
                  <SelectItem key={summary.room.id} value={summary.room.id}>
                    {summary.room.archivedAt === null
                      ? summary.room.name
                      : messages(msg`${{ name: summary.room.name }} (archived)`)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <h2 className="min-w-0 truncate font-semibold text-sm">
              {activeRoom?.room.name ?? productName}
            </h2>
          )}
        </div>
        {activeRoom !== null &&
        activeRoomBound &&
        activeRoom.room.archivedAt === null &&
        !showCard ? (
          <Button
            size="compact"
            variant="outline"
            disabled={!canInstantiate || submitting}
            onClick={() => setAddingMemberRoomId(activeRoom.room.id)}
          >
            <UserPlusIcon aria-hidden />
            <T>Add member</T>
          </Button>
        ) : null}
        <Button
          size="compact"
          variant="outline"
          disabled={shell === null || submitting}
          onClick={() => {
            setAddingMemberRoomId(null);
            updateSelection({ creating: true });
          }}
        >
          <PlusIcon aria-hidden />
          <T>New group chat</T>
        </Button>
        <Button
          size="compact"
          variant="outline"
          aria-label={gt`Open full N9 Bots page`}
          onClick={openFullPage}
        >
          <ArrowUpRightIcon aria-hidden />
          <span className="hidden sm:inline">
            <T>Full page</T>
          </span>
        </Button>
      </div>
      {listQuery.error === null || !roomsResolved ? null : (
        <p
          role="alert"
          className="border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-destructive text-xs"
        >
          {listQuery.error}
        </p>
      )}
      {firstLoadFailed ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <p role="alert" className="text-destructive text-xs">
            {listQuery.error}
          </p>
          <Button size="compact" variant="outline" onClick={() => listQuery.refresh()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : listLoading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center">
          <p role="status" className="text-muted-foreground text-xs">
            <T>Loading N9 Bots rooms…</T>
          </p>
        </div>
      ) : showCard ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex flex-col gap-1">
            <h3 className="font-semibold text-sm">
              <T>Start an N9 Bots group chat</T>
            </h3>
            <p className="text-muted-foreground text-xs">
              <T>
                Pick bots to join this room. Each one gets its own dedicated thread, capped by this
                thread's runtime mode.
              </T>
            </p>
          </div>
          {templatesQuery.error === null ? null : (
            <p role="alert" className="text-destructive text-xs">
              {templatesQuery.error}
            </p>
          )}
          {templatesQuery.error !== null ? null : templatesQuery.data === null ? (
            <p role="status" className="text-muted-foreground text-xs">
              <T>Loading N9 Bots…</T>
            </p>
          ) : templates.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>No active templates yet. Create one first.</T>
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {templates.map((template) => {
                const templateChoice = findBotModelChoiceForSelection(
                  modelChoices,
                  template.spec.defaultModel,
                  { requireInstance: true },
                );
                const overrideKey = modelOverrides[template.templateId];
                const overrideChoice =
                  overrideKey === undefined
                    ? null
                    : (modelChoices.find((choice) => choice.key === overrideKey) ?? null);
                const selectedKey = (overrideChoice ?? templateChoice)?.key ?? "";
                const unavailableLabel =
                  templateChoice === null
                    ? `${formatModelSelectionLabel(template.spec.defaultModel, providers, settings)} (${messages(msg("Currently unavailable"))})`
                    : templateChoice.label;
                const selectedChoice =
                  modelChoices.find((choice) => choice.key === selectedKey) ?? null;
                const displayedLabel = selectedChoice?.label ?? unavailableLabel;
                const preview = template.spec.persona.trim().slice(0, 140);
                return (
                  <li
                    key={template.templateId}
                    className="flex flex-col gap-2 rounded-md border border-border/60 bg-muted/20 p-2.5"
                  >
                    <div className="flex items-start gap-2">
                      <Checkbox
                        className="mt-0.5"
                        checked={isChecked(template.templateId)}
                        aria-label={template.name}
                        onCheckedChange={(checked) =>
                          setBotOverridesState((current) => {
                            const base =
                              current.threadKey === threadKey
                                ? current.overrides
                                : ({} as Readonly<Record<string, boolean>>);
                            return {
                              threadKey,
                              overrides: { ...base, [template.templateId]: checked === true },
                            };
                          })
                        }
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <BotIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span className="truncate font-medium text-sm">{template.name}</span>
                        </span>
                        {preview.length === 0 ? null : (
                          <p className="line-clamp-2 whitespace-pre-wrap text-muted-foreground text-xs">
                            {preview}
                          </p>
                        )}
                      </div>
                    </div>
                    <Select
                      value={selectedKey}
                      onValueChange={(value) => {
                        if (typeof value !== "string" || value.length === 0) return;
                        setModelOverridesState((current) => {
                          const base =
                            current.threadKey === threadKey
                              ? current.byBotId
                              : ({} as Readonly<Record<string, string>>);
                          return { threadKey, byBotId: { ...base, [template.templateId]: value } };
                        });
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full min-w-0"
                        aria-label={`${template.name}: ${messages(msg("Model"))}`}
                      >
                        <SelectValue>{displayedLabel}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {modelChoices.map((choice) => (
                          <SelectItem key={choice.key} value={choice.key}>
                            {choice.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </li>
                );
              })}
            </ul>
          )}
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium">
              <T>Group chat name</T>
            </span>
            <Input
              value={roomName}
              placeholder={defaultRoomName}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setRoomNameState({ threadKey, value });
              }}
            />
          </label>
          {modelChoices.length === 0 ? (
            <p role="alert" className="text-warning text-xs">
              <T>Enable at least one available model in Settings before starting a group chat.</T>
            </p>
          ) : null}
          {cardError === null ? null : (
            <p role="alert" className="text-destructive text-xs">
              {cardError}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {activeRoom === null ? null : (
              <Button
                size="compact"
                variant="ghost"
                onClick={() => {
                  setCardError(null);
                  updateSelection({ creating: false });
                }}
              >
                <T>Cancel</T>
              </Button>
            )}
            <Button
              size="compact"
              disabled={
                submitting ||
                shell === null ||
                checkedTemplates.length === 0 ||
                modelChoices.length === 0 ||
                !canCreate ||
                !canInstantiate
              }
              onClick={() => void createGroupChat()}
            >
              <T>Start N9 Bots group chat</T>
            </Button>
          </div>
        </div>
      ) : activeRoom === null ? null : (
        <>
          {cardError === null ? null : (
            <p
              role="alert"
              className="border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-destructive text-xs"
            >
              {cardError}
            </p>
          )}
          <OrcaGroupChatPane
            key={activeRoom.room.id}
            environmentId={threadRef.environmentId}
            roomId={activeRoom.room.id}
            summary={activeRoom}
            panelRef={threadRef}
            activeWorkspaceRoot={projectWorkspaceRoot}
            onOpenThread={(memberThreadId) =>
              useRightPanelStore.getState().openThread(threadRef, memberThreadId)
            }
          />
          {activeRoomBound ? (
            <AddMemberDialog
              key={`add-member:${activeRoom.room.id}`}
              environmentId={threadRef.environmentId}
              room={activeRoom}
              open={addingMember}
              onOpenChange={(open) => setAddingMemberRoomId(open ? activeRoom.room.id : null)}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
