// 职责：AgentBot (ANC) 工作区主区：显示选中的群聊或 Bot 私聊，处理没有房间、没有 Bot、未连接与 Labs 关闭等情况，并承载建群、加人与管理 Bots 弹窗。
// 边界：线程顶栏下与 /rooms 页共用；选中项由调用方持有（线程记在本机，/rooms 记在地址里）；聊天与右侧上下文面板都是 RoomView。
// 不变量：projectId 为空表示整个环境，此时不自动选房间而是列出全部房间；私聊只在点「开始私聊」后才创建，由服务端保证同一项目同一 Bot 只有一个。
import {
  type EnvironmentId,
  type ProjectId,
  type RoomBot,
  type RoomSummary,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { partitionArchivedRooms } from "@n9tools/client-runtime/state/rooms";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { useState, type ReactNode } from "react";

import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import type { BotSelection } from "../chat/workspaceModeStore";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { AddMemberDialog } from "./AddMemberDialog";
import { directChatBotId, shownRoom } from "./agentBot.logic";
import { CreateRoomDialog } from "./CreateRoomDialog";
import { ManageBotsDialog } from "./ManageBotsDialog";
import { NoAgentNotice, useRoomLacksAgent } from "./NoAgentNotice";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { useRoomsLabsEnabled } from "./roomLabs";
import { RoomView } from "./RoomView";

interface AgentBotWorkspaceProps {
  readonly environmentId: EnvironmentId | null;
  /** The project whose first room shows while nothing is picked; null lists every room instead. */
  readonly projectId: ProjectId | null;
  readonly selection: BotSelection | null;
  /** Null once the shown room is deleted. */
  readonly onSelect: (selection: BotSelection | null) => void;
  /** Set when an address asks for the new-room dialog. */
  readonly createRoomRequest?: {
    readonly projectId: ProjectId | null;
    readonly onClose: () => void;
  };
}

export function AgentBotWorkspaceView(props: AgentBotWorkspaceProps) {
  const labsEnabled = useRoomsLabsEnabled();
  const connected = useConnectedEnvironmentIds();
  if (!labsEnabled) {
    return (
      <EmptyPane
        title={<T>N9 Bots are off</T>}
        description={<T>Turn on N9 Bots in Labs to chat with bots here.</T>}
      >
        <Button size="compact" render={<Link to="/settings/labs" />}>
          <T>Open Labs</T>
        </Button>
      </EmptyPane>
    );
  }
  if (props.environmentId === null || !connected.includes(props.environmentId)) {
    return (
      <EmptyPane
        title={
          props.environmentId === null ? (
            <T>Connect an environment to use N9 Bots.</T>
          ) : (
            <T>This environment is not connected.</T>
          )
        }
        description={<T>Your bots and rooms come back when it reconnects.</T>}
      >
        <Button size="compact" variant="outline" render={<Link to="/settings/connections" />}>
          <T>Open Environments</T>
        </Button>
      </EmptyPane>
    );
  }
  return <ConnectedWorkspace {...props} environmentId={props.environmentId} />;
}

function ConnectedWorkspace(
  props: AgentBotWorkspaceProps & { readonly environmentId: EnvironmentId },
) {
  const { environmentId, projectId, selection, onSelect, createRoomRequest } = props;
  const listQuery = useEnvironmentQuery(roomEnvironment.list({ environmentId, input: {} }));
  const botsQuery = useEnvironmentQuery(roomEnvironment.bots({ environmentId, input: {} }));
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(environmentId));
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [addingMemberTo, setAddingMemberTo] = useState<string | null>(null);
  const [managing, setManaging] = useState(false);
  const rooms = listQuery.data?.rooms ?? [];
  const bots = botsQuery.data?.bots ?? [];
  const room = shownRoom(rooms, selection, projectId);
  const pickedBot =
    selection?.kind === "bot" ? (bots.find((bot) => bot.id === selection.botId) ?? null) : null;
  const addingMemberRoom = rooms.find((summary) => summary.room.id === addingMemberTo) ?? null;
  const currentProjectId =
    room?.room.projectId ?? (selection?.kind === "bot" ? selection.projectId : projectId);
  const error = listQuery.error ?? botsQuery.error;
  const openRoom = (roomId: string) => onSelect({ kind: "room", environmentId, roomId });
  const actions = (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button size="compact" disabled={!canCreate} onClick={() => setCreatingRoom(true)}>
        <T>New room</T>
      </Button>
      {currentProjectId === null ? null : (
        <Button size="compact" variant="outline" onClick={() => setManaging(true)}>
          <T>Manage bots</T>
        </Button>
      )}
    </div>
  );

  let content: ReactNode;
  if (room !== null) {
    content = (
      <RoomView
        key={room.room.id}
        environmentId={environmentId}
        roomId={room.room.id}
        onAddMember={() => setAddingMemberTo(room.room.id)}
        onManageBots={() => setManaging(true)}
        onDeleted={() => onSelect(null)}
      />
    );
  } else if (error !== null) {
    content = (
      <EmptyPane title={<T>Could not load N9 Bots</T>} description={error}>
        <Button
          size="compact"
          variant="outline"
          onClick={() => {
            listQuery.refresh();
            botsQuery.refresh();
          }}
        >
          <T>Retry</T>
        </Button>
      </EmptyPane>
    );
  } else if (
    listQuery.data === null ||
    botsQuery.data === null ||
    // A room made a moment ago is picked before the reloaded list has it.
    (selection !== null && listQuery.isPending)
  ) {
    content = (
      <p role="status" className="m-auto text-muted-foreground text-sm">
        <T>Loading N9 Bots rooms…</T>
      </p>
    );
  } else if (pickedBot !== null && selection?.kind === "bot") {
    content = (
      <StartDirectChat
        key={pickedBot.id}
        environmentId={environmentId}
        projectId={selection.projectId}
        bot={pickedBot}
        onStarted={openRoom}
      />
    );
  } else if (selection !== null) {
    content = (
      <EmptyPane
        title={<T>That N9 Bots room is not available.</T>}
        description={<T>Pick another room from the list or create a new one.</T>}
      >
        {actions}
      </EmptyPane>
    );
  } else if (projectId === null && rooms.length > 0) {
    content = <RoomDirectory rooms={rooms} onOpen={openRoom} actions={actions} />;
  } else {
    content = (
      <EmptyPane
        title={bots.length === 0 ? <T>No bots yet</T> : <T>No N9 Bots rooms yet.</T>}
        description={
          bots.length === 0 ? (
            <T>Create a bot, then chat with it alone or bring several into a room.</T>
          ) : (
            <T>Pick a bot in the sidebar to chat alone, or create a room for several.</T>
          )
        }
      >
        {actions}
      </EmptyPane>
    );
  }

  return (
    <>
      <div className="flex min-h-0 min-w-0 flex-1">{content}</div>
      <CreateRoomDialog
        environmentId={environmentId}
        open={creatingRoom || createRoomRequest !== undefined}
        defaultProjectId={createRoomRequest?.projectId ?? currentProjectId}
        onOpenChange={(open) => {
          setCreatingRoom(open);
          if (!open) createRoomRequest?.onClose();
        }}
        onCreated={(roomId) => {
          setCreatingRoom(false);
          openRoom(roomId);
        }}
      />
      {addingMemberRoom === null ? null : (
        <AddMemberDialog
          key={addingMemberRoom.room.id}
          environmentId={environmentId}
          room={addingMemberRoom}
          open
          onOpenChange={(open) => {
            if (!open) setAddingMemberTo(null);
          }}
        />
      )}
      {currentProjectId === null ? null : (
        <ManageBotsDialog
          environmentId={environmentId}
          projectId={currentProjectId}
          botId={(room === null ? pickedBot?.id : directChatBotId(room)) ?? undefined}
          open={managing}
          onOpenChange={setManaging}
        />
      )}
    </>
  );
}

function StartDirectChat(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly bot: RoomBot;
  readonly onStarted: (roomId: string) => void;
}) {
  const { environmentId, projectId, bot } = props;
  const openDirectChat = useAtomCommand(roomEnvironment.openDirectChat, { reportFailure: false });
  const canOpen = useAtomValue(roomEnvironment.openDirectChat.permissionAtom(environmentId));
  const lacksAgent = useRoomLacksAgent(environmentId, projectId);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setStarting(true);
    setError(null);
    // The server keeps it to one room per project and bot, whoever asks and however often.
    const opened = await openDirectChat({ environmentId, input: { projectId, botId: bot.id } });
    setStarting(false);
    if (opened._tag === "Success") props.onStarted(opened.value.room.id);
    else setError(roomCommandFailure(opened));
  };
  return (
    <EmptyPane
      title={bot.name}
      description={<T>You have no private chat with this bot in this project yet.</T>}
    >
      {lacksAgent ? (
        <NoAgentNotice environmentId={environmentId} />
      ) : (
        <Button size="compact" disabled={!canOpen || starting} onClick={() => void start()}>
          <T>Start private chat</T>
        </Button>
      )}
      {error === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </EmptyPane>
  );
}

function RoomDirectory(props: {
  readonly rooms: ReadonlyArray<RoomSummary>;
  readonly onOpen: (roomId: string) => void;
  readonly actions: ReactNode;
}) {
  const { active, archived } = partitionArchivedRooms(props.rooms);
  const [archivedOpen, setArchivedOpen] = useState(active.length === 0);
  const row = ({ room, members, state }: RoomSummary) => (
    <button
      key={room.id}
      type="button"
      className="flex cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start [content-visibility:auto] hover:bg-accent"
      onClick={() => props.onOpen(room.id)}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-medium text-sm">{room.name}</span>
        {room.archivedAt === null && state.paused ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 text-3xs text-muted-foreground">
            <T>Stopped</T>
          </span>
        ) : null}
      </span>
      <span className="truncate text-muted-foreground text-xs">
        {members.map((member) => member.name).join(", ")}
      </span>
    </button>
  );
  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-xl flex-col gap-1 p-6">
        <div className="flex items-center justify-between gap-2 pb-2">
          <h2 className="font-semibold">
            <T>Pick an N9 Bots room</T>
          </h2>
          {props.actions}
        </div>
        {active.map(row)}
        {archived.length === 0 ? null : (
          <div className="mt-2 flex flex-col gap-1">
            <CollapsibleSectionHeader
              variant="panel"
              expanded={archivedOpen}
              accessory={
                <span className="text-muted-foreground tabular-nums">{archived.length}</span>
              }
              onClick={() => setArchivedOpen((open) => !open)}
            >
              <T context="list section of archived rooms">Archived</T>
            </CollapsibleSectionHeader>
            {archivedOpen ? archived.map(row) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function EmptyPane(props: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>{props.children}</EmptyContent>
    </Empty>
  );
}
