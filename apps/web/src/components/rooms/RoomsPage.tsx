// 职责：/rooms 页：把地址里的环境、房间与 Bot 翻译成 AgentBot 工作区的选中项，并提供环境切换。
// 边界：环境用 `env` 查询参数钉住；选中写回 `room` 或 `bot`+`project`；列表、聊天与各种空状态都在 AgentBotWorkspaceView。
// 不变量：这一页永远是 AgentBot 模式；切换环境会清掉另一个环境的选择；`new` 打开建群弹窗，关闭时从地址里去掉。
import { EnvironmentId, ProjectId } from "@n9tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { WorkspaceModeSwitcher } from "../chat/WorkspaceModeSwitcher";
import type { BotSelection } from "../chat/workspaceModeStore";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { AgentBotWorkspaceView } from "./AgentBotWorkspaceView";

export interface RoomsSearch {
  readonly env?: string | undefined;
  readonly room?: string | undefined;
  /** A bot picked in the sidebar that may have no private chat in `project` yet. */
  readonly bot?: string | undefined;
  /** Set to open the new-room dialog, e.g. from the command palette. */
  readonly new?: string | undefined;
  /** The home folder the new-room dialog offers first, or the picked bot's project. */
  readonly project?: string | undefined;
}

export function roomsSearchOf(selection: BotSelection): RoomsSearch {
  return selection.kind === "room"
    ? { env: selection.environmentId, room: selection.roomId }
    : { env: selection.environmentId, project: selection.projectId, bot: selection.botId };
}

export function roomsSelection(
  search: RoomsSearch,
  environmentId: EnvironmentId | null,
): BotSelection | null {
  if (environmentId === null) return null;
  if (search.room !== undefined) return { kind: "room", environmentId, roomId: search.room };
  if (search.bot === undefined || search.project === undefined) return null;
  return {
    kind: "bot",
    environmentId,
    projectId: ProjectId.make(search.project),
    botId: search.bot,
  };
}

export function RoomsPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/rooms" });
  const navigate = useNavigate();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  // An environment the address names stays pinned even while it is away.
  const environmentId =
    search.env !== undefined
      ? EnvironmentId.make(search.env)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const environmentLabel =
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  const go = (next: RoomsSearch) => void navigate({ to: "/rooms", search: next, replace: true });

  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <div className="@container/mode-header flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            <T>N9 Bots</T>
          </h1>
          {connected.length > 1 && environmentId !== null ? (
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (typeof value === "string") go({ env: value });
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
          <WorkspaceModeSwitcher mode="agentbot-anc" />
        </div>
      </WorkspacePageHeader>
      <AgentBotWorkspaceView
        key={environmentId}
        environmentId={environmentId}
        projectId={null}
        selection={roomsSelection(search, environmentId)}
        onSelect={(selection) =>
          go(selection === null ? { env: environmentId ?? undefined } : roomsSearchOf(selection))
        }
        {...(search.new === undefined
          ? {}
          : {
              createRoomRequest: {
                projectId: search.project === undefined ? null : ProjectId.make(search.project),
                onClose: () => go({ env: search.env, room: search.room }),
              },
            })}
      />
    </SidebarInset>
  );
}
