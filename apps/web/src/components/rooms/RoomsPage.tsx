// 职责：房间模块的列表页（/rooms）与房间内容窗口（/rooms/$roomId）；?room= 旧链接在路由层重定向到内容窗口。
// 边界：环境由 `env` 查询参数钉住；房间列表数据来自 client-runtime 的 rooms state；Bot 创建不打开房间。
import {
  EnvironmentId,
  ProjectId,
  type EnvironmentId as EnvironmentIdType,
} from "@n9tools/contracts";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LayoutTemplateIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { ROOMS_SIDEBAR_COMPACT_MAX_WIDTH, useObservedWidth } from "../../hooks/useObservedWidth";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentQuery } from "../../state/query";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarInset } from "../ui/sidebar";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { AddMemberDialog } from "./AddMemberDialog";
import { BotConversationView } from "./BotConversationView";
import { CreateRoomDialog } from "./CreateRoomDialog";
import { RoomView } from "./RoomView";
import { botEnvironment, roomEnvironment } from "./roomAtoms";
import { useRoomsLabsEnabled } from "./roomLabs";
import { partitionArchivedRooms } from "@n9tools/client-runtime/state/rooms";
import { Button } from "../ui/button";

export interface RoomsSearch {
  readonly env?: string | undefined;
  readonly room?: string | undefined;
  readonly bot?: string | undefined;
  /** Set to open the new-room dialog, e.g. from the command palette. */
  readonly new?: string | undefined;
  /** The home folder the new-room dialog offers first. */
  readonly project?: string | undefined;
}

function RoomsSurface(props: { readonly roomId?: string | undefined }) {
  const gt = useGT();
  const navigate = useNavigate();
  const labsEnabled = useRoomsLabsEnabled();
  const search = useSearch({ from: "/_chat/rooms" });
  const params = useParams({ strict: false });
  const routeRoomId =
    props.roomId ?? (typeof params.roomId === "string" ? params.roomId : undefined);
  const [layoutRef, layoutWidth] = useObservedWidth<HTMLDivElement>();
  const [creatingRoomState, setCreatingRoom] = useState(false);
  const creatingRoom = creatingRoomState || search.new !== undefined;
  const [addingMemberTo, setAddingMemberTo] = useState<string | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);

  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const environmentId: EnvironmentIdType | null =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);

  const listQuery = useEnvironmentQuery(
    environmentId === null ? null : roomEnvironment.list({ environmentId, input: {} }),
  );
  const botsQuery = useEnvironmentQuery(
    environmentId === null ? null : botEnvironment.list({ environmentId, input: {} }),
  );
  const rooms = listQuery.data?.rooms ?? [];
  const { active: activeRooms, archived: archivedRooms } = partitionArchivedRooms(rooms);
  const selectedBotId = search.bot ?? null;
  const selectedRoom =
    routeRoomId === undefined
      ? null
      : (rooms.find((summary) => summary.room.id === routeRoomId) ?? null);
  const showArchived = archivedOpen || selectedRoom?.room.archivedAt != null;
  const activeBots = (botsQuery.data?.bots ?? []).filter((bot) => bot.status === "active");
  const botRow = (bot: (typeof activeBots)[number]) => (
    <Link
      key={bot.botId}
      to="/rooms"
      search={{ env: environmentId ?? undefined, bot: bot.botId }}
      className="flex cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start hover:bg-accent data-[selected=true]:bg-accent"
      data-selected={bot.botId === selectedBotId ? "true" : undefined}
    >
      <span className="truncate font-medium text-sm">{bot.name}</span>
    </Link>
  );
  const roomRow = (summary: (typeof rooms)[number]) => (
    <Link
      key={summary.room.id}
      to="/rooms/$roomId"
      params={{ roomId: summary.room.id }}
      search={{ env: environmentId ?? undefined }}
      className="flex cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start hover:bg-accent data-[selected=true]:bg-accent"
      data-selected={summary.room.id === routeRoomId ? "true" : undefined}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-medium text-sm">{summary.room.name}</span>
        {summary.room.archivedAt === null && summary.state.paused ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 text-3xs text-muted-foreground">
            <T>Stopped</T>
          </span>
        ) : null}
      </span>
      <span className="truncate text-muted-foreground text-xs">
        {summary.members.length} ·{" "}
        {summary.room.replyPolicy === "mentions" ? <T>mentions</T> : <T>all</T>}
      </span>
    </Link>
  );
  const addingMemberRoom =
    addingMemberTo === null
      ? null
      : (rooms.find((summary) => summary.room.id === addingMemberTo) ?? null);
  const goList = () =>
    void navigate({ to: "/rooms", search: { env: environmentId ?? undefined }, replace: true });
  const environmentLabel =
    environmentId === null
      ? null
      : (connected.find((environment) => environment.environmentId === environmentId)?.label ??
        environmentId);

  if (!labsEnabled) {
    return (
      <SidebarInset {...workspaceAreaProps("rooms", 1)} className="h-dvh">
        <WorkspacePageHeader electron={isElectron} className="border-b" />
        <div className="mx-auto flex max-w-md flex-col items-center gap-3 p-8 text-center">
          <h1 className="font-semibold text-xl">
            <T>N9 Bots are off</T>
          </h1>
          <p className="text-muted-foreground text-sm">
            <T>Turn on N9 Bots in Labs to open N9 Bots from the command palette.</T>
          </p>
          <Button render={<Link to="/settings/labs" />}>
            <T>Open Labs</T>
          </Button>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            <T>N9 Bots</T>
          </h1>
          {connected.length > 1 && environmentId !== null ? (
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (typeof value === "string") {
                  const next = EnvironmentId.make(value);
                  void navigate({
                    to: "/rooms",
                    search: { env: next },
                    replace: true,
                  });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
                <SelectValue>{environmentLabel ?? environmentId}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {connected.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : environmentLabel === null ? null : (
            <span className="truncate text-muted-foreground text-xs">{environmentLabel}</span>
          )}
        </WorkspacePageHeader>
        <div ref={layoutRef} className="flex min-h-0 min-w-0 flex-1">
          <aside
            aria-label={gt`N9 Bots`}
            className={cn(
              "flex min-h-0 shrink-0 flex-col border-e border-border/60",
              layoutWidth !== null && layoutWidth < ROOMS_SIDEBAR_COMPACT_MAX_WIDTH
                ? "w-52"
                : "w-64",
            )}
          >
            <div className="flex flex-col gap-1.5 border-b border-border/60 px-3 py-2">
              <span className="min-w-0 truncate whitespace-nowrap font-medium text-sm">
                <T>N9 Bots</T>
              </span>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  size="compact"
                  variant="outline"
                  disabled={environmentId === null}
                  title={gt`Create room`}
                  onClick={() => setCreatingRoom(true)}
                >
                  <T>Create room</T>
                </Button>
                <Button
                  size="compact"
                  variant="outline"
                  disabled={environmentId === null}
                  title={gt`Bot templates`}
                  render={<Link to="/bot-templates" search={{ env: environmentId ?? undefined }} />}
                >
                  <LayoutTemplateIcon />
                  <T>Bot templates</T>
                </Button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
              {activeBots.length === 0 ? null : (
                <div className="mb-2 flex flex-col gap-1 border-b border-border/60 pb-2">
                  <span className="px-2 font-medium text-muted-foreground text-xs">
                    <T>Bots</T>
                  </span>
                  {activeBots.map(botRow)}
                </div>
              )}
              {environmentId === null ? (
                <p className="p-2 text-muted-foreground text-sm">
                  {asked === null ? (
                    <T>Connect an environment to use N9 Bots.</T>
                  ) : (
                    <T>This environment is not connected.</T>
                  )}
                </p>
              ) : listQuery.error !== null ? (
                <p role="alert" className="p-2 text-destructive text-sm">
                  {listQuery.error}
                </p>
              ) : rooms.length === 0 ? (
                <p className="p-2 text-muted-foreground text-sm">
                  {listQuery.isPending ? (
                    <T>Loading N9 Bots rooms…</T>
                  ) : (
                    <T>No N9 Bots rooms yet.</T>
                  )}
                </p>
              ) : (
                <>
                  {activeRooms.map(roomRow)}
                  {archivedRooms.length === 0 ? null : (
                    <div className="mt-2 flex flex-col gap-1">
                      <CollapsibleSectionHeader
                        variant="panel"
                        expanded={showArchived}
                        accessory={
                          <span className="text-muted-foreground tabular-nums">
                            {archivedRooms.length}
                          </span>
                        }
                        onClick={() => setArchivedOpen(!showArchived)}
                      >
                        <T context="list section of archived rooms">Archived</T>
                      </CollapsibleSectionHeader>
                      {showArchived ? archivedRooms.map(roomRow) : null}
                    </div>
                  )}
                </>
              )}
            </div>
          </aside>
          {environmentId !== null && selectedBotId !== null ? (
            <BotConversationView
              key={`${environmentId}:${selectedBotId}`}
              environmentId={environmentId}
              botId={selectedBotId}
            />
          ) : routeRoomId !== undefined && selectedRoom !== null && environmentId !== null ? (
            <RoomView
              key={selectedRoom.room.id}
              environmentId={environmentId}
              roomId={selectedRoom.room.id}
              onAddMember={() => setAddingMemberTo(selectedRoom.room.id)}
              onDeleted={() => goList()}
            />
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              {environmentId === null ? (
                <>
                  <p className="font-medium">
                    {asked === null ? (
                      <T>Connect an environment to use N9 Bots.</T>
                    ) : (
                      <T>This environment is not connected.</T>
                    )}
                  </p>
                  <p className="max-w-sm text-muted-foreground text-sm">
                    <T>Connect an environment in Settings to start using N9 Bots.</T>
                  </p>
                </>
              ) : listQuery.error !== null ? (
                <>
                  <p role="alert" className="text-destructive text-sm">
                    {listQuery.error}
                  </p>
                  <Button size="compact" variant="outline" onClick={() => listQuery.refresh()}>
                    <T>Retry</T>
                  </Button>
                </>
              ) : listQuery.isPending ? (
                <p role="status" className="text-muted-foreground text-sm">
                  <T>Loading N9 Bots rooms…</T>
                </p>
              ) : routeRoomId !== undefined ? (
                <>
                  <p className="font-medium">
                    <T>That N9 Bots room is not available.</T>
                  </p>
                  <p className="max-w-sm text-muted-foreground text-sm">
                    <T>Pick another room from the list or create a new one.</T>
                  </p>
                </>
              ) : rooms.length === 0 ? (
                <>
                  <p className="font-medium">
                    <T>No N9 Bots rooms yet.</T>
                  </p>
                  <p className="max-w-sm text-muted-foreground text-sm">
                    <T>Or create one and invite N9 Bots to work together.</T>
                  </p>
                </>
              ) : (
                <>
                  <p className="font-medium">
                    <T>Pick an N9 Bots room</T>
                  </p>
                  <p className="max-w-sm text-muted-foreground text-sm">
                    <T>Or create one and invite N9 Bots to work together.</T>
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      {environmentId === null ? null : (
        <>
          <CreateRoomDialog
            environmentId={environmentId}
            open={creatingRoom}
            defaultProjectId={search.project === undefined ? null : ProjectId.make(search.project)}
            onOpenChange={(open) => {
              setCreatingRoom(open);
              if (!open && search.new !== undefined) {
                if (routeRoomId !== undefined) {
                  void navigate({
                    to: "/rooms/$roomId",
                    params: { roomId: routeRoomId },
                    search: { env: environmentId },
                  });
                } else {
                  void navigate({ to: "/rooms", search: { env: environmentId } });
                }
              }
            }}
            onCreated={(roomId) => {
              setCreatingRoom(false);
              void navigate({
                to: "/rooms/$roomId",
                params: { roomId },
                search: { env: environmentId },
              });
            }}
          />
          {addingMemberRoom === null ? null : (
            <AddMemberDialog
              key={`add-member:${environmentId}:${addingMemberRoom.room.id}`}
              environmentId={environmentId}
              room={addingMemberRoom}
              open={addingMemberTo !== null}
              onOpenChange={(open) => {
                if (!open) setAddingMemberTo(null);
              }}
            />
          )}
        </>
      )}
    </SidebarInset>
  );
}

export function RoomsPage() {
  return <RoomsSurface />;
}

export function RoomContentPage() {
  const { roomId } = useParams({ from: "/_chat/rooms/$roomId" });
  return <RoomsSurface roomId={roomId} />;
}
