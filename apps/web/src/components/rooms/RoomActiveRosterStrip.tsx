// 职责：房间顶部实时成员状态条：始终展示所有成员紧凑胶囊与静态状态点（思考中/执行工具/等待审批/排队/空闲/已停滞），支持点击 @提及 或打开右侧成员会话抽屉。
// 边界：禁止持续重绘高耗 GPU CSS 动画；仅对运行中成员按需订阅工具状态；无轮询。
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  Room,
  RoomMember,
  RoomPendingDelivery,
  ThreadId,
} from "@n9tools/contracts";
import {
  roomMemberThreadState,
  roomOrchestration,
  type RoomMemberThreadState,
} from "@n9tools/client-runtime/state/rooms";
import * as Option from "effect/Option";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  AtSignIcon,
  FolderIcon,
  HeartPulseIcon,
  MessageSquareTextIcon,
  SettingsIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useEnvironmentThread } from "../../state/threads";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { roomMemberCurrentFolder } from "./roomContext.logic";
import {
  memberAvatarInitial,
  memberAvatarTone,
  resolveRosterMemberStatus,
  shortModelName,
  type RosterMemberLiveStatus,
} from "./roomBubble.logic";

const RUNNING_TOOL_TYPES = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

const LIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const STATUS_DOT_CLASS: Record<RosterMemberLiveStatus, string> = {
  thinking: "bg-info",
  running_tool: "bg-info",
  waiting_approval: "bg-warning",
  queued: "bg-amber-500/80",
  stalled: "bg-warning",
  crashed: "bg-destructive",
  idle: "bg-muted-foreground/40",
};

function rosterStatusLabel(status: RosterMemberLiveStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "thinking":
      return gt`Thinking`;
    case "running_tool":
      return gt`Running tool`;
    case "waiting_approval":
      return gt`Waiting for approval`;
    case "queued":
      return gt`Queued`;
    case "stalled":
      return gt`Stalled`;
    case "crashed":
      return gt`Failed`;
    case "idle":
      return gt`Idle`;
  }
}

function MemberRosterCapsuleInner(props: {
  readonly member: RoomMember;
  readonly isLead: boolean;
  readonly pinnedVersion: number | undefined;
  readonly updateAvailable: boolean;
  readonly currentFolder: string | null;
  readonly folderThreads: ReadonlyArray<{ readonly threadId: ThreadId; readonly folder: string }>;
  readonly primaryThreadId: ThreadId | null;
  readonly threadState: RoomMemberThreadState | null;
  readonly pending: ReadonlyArray<Pick<RoomPendingDelivery, "targetMemberId" | "status">>;
  readonly runningTool: boolean;
  readonly currentHost?: boolean;
  readonly canMention: boolean;
  readonly onMention: (memberName: string) => void;
  readonly onOpenMemberSession: (memberId: string, threadId?: ThreadId | null) => void;
  readonly onOpenFolderThread: (threadId: ThreadId) => void;
  readonly onOpenMemberSettings?: ((memberId: string) => void) | undefined;
  readonly onRemove: (() => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const lastActivity = useRelativeTimeState(props.member.lastActivityAt ?? null);
  const nextHeartbeat =
    props.member.heartbeat?.enabled === true && props.member.nextHeartbeatAt !== undefined
      ? formatUpcomingTimestamp(props.member.nextHeartbeatAt, timestampFormat)
      : null;
  const modelLabel = shortModelName(props.member.defaultModel?.model);
  const status =
    props.member.kind === "human"
      ? null
      : resolveRosterMemberStatus({
          member: props.member,
          threadState: props.threadState,
          pending: props.pending,
          runningTool: props.runningTool,
        });
  const statusLabel = status === null ? null : rosterStatusLabel(status, gt);
  const statusDescription =
    statusLabel === null
      ? null
      : lastActivity.status === "relative"
        ? m(msg`${{ status: statusLabel }} · last activity ${{ time: lastActivity.label }}`)
        : statusLabel;
  const avatarSeed = String(props.member.botId ?? props.member.memberId);

  const pillContent = (
    <>
      {props.member.kind === "bot" ? (
        <span
          aria-hidden
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-full font-semibold text-3xs",
            memberAvatarTone(avatarSeed),
          )}
        >
          {memberAvatarInitial(props.member.name)}
        </span>
      ) : (
        <UserIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="truncate font-medium text-foreground">{props.member.name}</span>
      {props.isLead ? (
        <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 font-medium text-3xs text-primary">
          <T>Lead</T>
        </span>
      ) : null}
      {props.pinnedVersion === undefined ? null : (
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
          {`v${props.pinnedVersion}`}
        </span>
      )}
      {props.updateAvailable ? (
        <span className="shrink-0 rounded-full bg-info/10 px-1.5 py-0.5 text-3xs text-info-foreground">
          <T>Update available</T>
        </span>
      ) : null}
      {props.currentFolder === null ? null : (
        <span className="inline-flex max-w-28 shrink-0 items-center gap-0.5 text-muted-foreground">
          <FolderIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate" aria-hidden>
            {props.currentFolder}
          </span>
          <span className="sr-only">{m(msg`Works in ${{ folder: props.currentFolder }}`)}</span>
        </span>
      )}
      {status !== null && statusLabel !== null && statusDescription !== null ? (
        <SharedTooltipTrigger
          label={statusDescription}
          render={
            <span
              className="inline-flex shrink-0 items-center gap-1"
              data-member-live-status={status}
            />
          }
        >
          <span
            role="img"
            aria-label={statusDescription}
            className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[status])}
          />
          <span
            className={cn(
              "shrink-0 text-3xs",
              status === "crashed"
                ? "font-medium text-destructive"
                : status === "waiting_approval" || status === "stalled"
                  ? "font-medium text-warning-foreground"
                  : status === "thinking" || status === "running_tool"
                    ? "font-medium text-info-foreground"
                    : "text-muted-foreground",
            )}
          >
            {statusLabel}
          </span>
        </SharedTooltipTrigger>
      ) : null}
      {nextHeartbeat === null ? null : (
        <SharedTooltipTrigger
          label={m(msg`Next heartbeat ${{ time: nextHeartbeat }}`)}
          render={
            <span
              role="img"
              className="inline-flex shrink-0 items-center text-muted-foreground"
              aria-label={m(msg`Next heartbeat ${{ time: nextHeartbeat }}`)}
            />
          }
        >
          <HeartPulseIcon className="size-3 shrink-0" aria-hidden />
        </SharedTooltipTrigger>
      )}
    </>
  );

  if (props.currentHost === true) {
    return (
      <span
        aria-current="true"
        className="inline-flex max-w-72 items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-1 text-xs"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">{pillContent}</span>
        <span className="shrink-0 text-muted-foreground">
          <T>Current thread</T>
        </span>
      </span>
    );
  }

  if (props.member.kind === "human") {
    return (
      <span className="inline-flex max-w-64 items-center gap-1.5 rounded-full border border-border/60 bg-muted/30 px-2.5 py-1 text-xs">
        {props.primaryThreadId === null ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">{pillContent}</span>
        ) : (
          <button
            type="button"
            className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-start"
            aria-label={gt`Open member thread`}
            onClick={() => props.onOpenFolderThread(props.primaryThreadId!)}
          >
            {pillContent}
          </button>
        )}
      </span>
    );
  }

  return (
    <span
      data-roster-member={props.member.memberId}
      className="inline-flex max-w-80 items-center gap-1 rounded-full border border-border/70 bg-card px-2 py-0.5 text-xs shadow-2xs"
    >
      <Menu>
        <MenuTrigger
          aria-label={gt`Actions for ${{ name: props.member.name }}`}
          className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-0.5 py-0.5 text-start outline-hidden hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {pillContent}
        </MenuTrigger>
        <MenuPopup align="start" side="bottom">
          {modelLabel !== null ? (
            <div className="px-2 py-1 text-muted-foreground text-xs">{modelLabel}</div>
          ) : null}
          <MenuItem disabled={!props.canMention} onClick={() => props.onMention(props.member.name)}>
            <AtSignIcon className="size-3.5" aria-hidden />
            <T>@Mention</T>
          </MenuItem>
          <MenuItem
            onClick={() => props.onOpenMemberSession(props.member.memberId, props.primaryThreadId)}
          >
            <MessageSquareTextIcon className="size-3.5" aria-hidden />
            <T>View member session</T>
          </MenuItem>
          {props.folderThreads.length > 1 ? (
            <>
              <MenuSeparator />
              {props.folderThreads.map((thread) => (
                <MenuItem
                  key={thread.threadId}
                  onClick={() => props.onOpenMemberSession(props.member.memberId, thread.threadId)}
                >
                  <FolderIcon className="size-3.5" aria-hidden />
                  {m(msg`Open thread in ${{ folder: thread.folder }}`)}
                </MenuItem>
              ))}
            </>
          ) : null}
          {props.onOpenMemberSettings === undefined ? null : (
            <MenuItem onClick={() => props.onOpenMemberSettings?.(props.member.memberId)}>
              <SettingsIcon className="size-3.5" aria-hidden />
              <T>Member settings</T>
            </MenuItem>
          )}
          {props.onRemove === null ? null : (
            <>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={props.onRemove}>
                <Trash2Icon className="size-3.5" aria-hidden />
                <T>Remove member</T>
              </MenuItem>
            </>
          )}
        </MenuPopup>
      </Menu>
      {props.primaryThreadId === null ? null : (
        <SharedTooltipTrigger
          label={gt`View member session`}
          render={
            <button
              type="button"
              className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
              aria-label={gt`Open member thread`}
              onClick={() =>
                props.onOpenMemberSession(props.member.memberId, props.primaryThreadId)
              }
            />
          }
        >
          <ArrowUpRightIcon className="size-3" aria-hidden />
        </SharedTooltipTrigger>
      )}
      {props.onRemove === null ? null : (
        <SharedTooltipTrigger
          label={gt`Remove member`}
          render={
            <button
              type="button"
              className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-destructive"
              aria-label={gt`Remove member`}
              onClick={props.onRemove}
            />
          }
        >
          <Trash2Icon className="size-3" aria-hidden />
        </SharedTooltipTrigger>
      )}
    </span>
  );
}

type MemberRosterCapsuleProps = Omit<
  Parameters<typeof MemberRosterCapsuleInner>[0],
  "runningTool"
> & {
  readonly environmentId: EnvironmentId;
};

function ProbedMemberRosterCapsule(
  props: MemberRosterCapsuleProps & { readonly probeThreadId: ThreadId },
) {
  const threadState = useEnvironmentThread(props.environmentId, props.probeThreadId);
  const projection = Option.getOrNull(threadState.data);
  const activeRunId =
    projection?.runs.findLast((run) => LIVE_RUN_STATUSES.has(run.status))?.id ?? null;
  const runningTool =
    activeRunId !== null &&
    (projection?.turnItems ?? []).some(
      (item) =>
        item.runId === activeRunId &&
        RUNNING_TOOL_TYPES.has(item.type) &&
        (item.status === "running" || item.status === "pending"),
    );
  return <MemberRosterCapsuleInner {...props} runningTool={runningTool} />;
}

function MemberRosterCapsule(props: MemberRosterCapsuleProps) {
  const probeThreadId =
    props.member.kind === "bot" &&
    props.primaryThreadId !== null &&
    (props.threadState?.active === true || props.member.health === "working")
      ? props.primaryThreadId
      : null;
  if (probeThreadId !== null) {
    return <ProbedMemberRosterCapsule {...props} probeThreadId={probeThreadId} />;
  }
  return <MemberRosterCapsuleInner {...props} runningTool={false} />;
}

export function RoomActiveRosterStrip(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Room;
  readonly members: ReadonlyArray<RoomMember>;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly pending: ReadonlyArray<Pick<RoomPendingDelivery, "targetMemberId" | "status">>;
  readonly templateHeadById: ReadonlyMap<string, number>;
  readonly folderCount: number;
  readonly folderName: (projectId: ProjectId) => string;
  readonly threadCanOpen: (threadId: string) => boolean;
  readonly compact?: boolean | undefined;
  readonly hostThreadId?: ThreadId | undefined;
  readonly canMention: boolean;
  readonly canRemoveMember: boolean;
  readonly archived: boolean;
  readonly legacyRoom: boolean;
  readonly onMention: (memberName: string) => void;
  readonly onOpenMemberSession: (memberId: string, threadId?: ThreadId | null) => void;
  readonly onOpenFolderThread: (threadId: ThreadId) => void;
  readonly onOpenMemberSettings?: ((memberId: string) => void) | undefined;
  readonly onRemoveMember: (member: RoomMember) => void;
}) {
  const gt = useGT();
  const orchestration = roomOrchestration(props.room);
  const moderatorInstanceId =
    orchestration.mode === "group_engine" ? orchestration.moderatorInstanceId : null;

  if (props.members.length === 0) return null;

  return (
    <ul
      aria-label={gt`Room members`}
      data-testid="room-active-roster-strip"
      className={cn(
        "flex min-w-0 flex-nowrap items-center overflow-x-auto pb-0.5",
        props.compact ? "gap-1" : "gap-1.5",
      )}
    >
      {props.members.map((member) => {
        const folderThreads = member.threads
          .filter((thread) => props.threadCanOpen(thread.threadId))
          .map((thread) => ({
            threadId: thread.threadId,
            folder: props.folderName(thread.projectId),
          }));
        const primaryThreadId = props.threadCanOpen(member.threadId)
          ? member.threadId
          : (folderThreads[0]?.threadId ?? null);
        const canRemove =
          member.kind === "bot" &&
          props.canRemoveMember &&
          !props.archived &&
          !props.legacyRoom &&
          member.instanceId !== undefined;
        return (
          <li key={member.memberId} className="shrink-0">
            <MemberRosterCapsule
              environmentId={props.environmentId}
              member={member}
              isLead={
                moderatorInstanceId !== null &&
                member.instanceId !== undefined &&
                member.instanceId === moderatorInstanceId
              }
              pinnedVersion={member.pinnedVersion}
              updateAvailable={
                (member.sourceBotId ?? null) === null &&
                member.templateId !== undefined &&
                member.pinnedVersion !== undefined &&
                (props.templateHeadById.get(member.templateId) ?? 0) > member.pinnedVersion
              }
              currentFolder={
                props.folderCount > 1 && member.kind === "bot"
                  ? props.folderName(roomMemberCurrentFolder(member, props.room))
                  : null
              }
              folderThreads={folderThreads}
              primaryThreadId={primaryThreadId}
              threadState={roomMemberThreadState(props.snapshot, member)}
              pending={props.pending}
              currentHost={
                props.compact === true &&
                props.hostThreadId !== undefined &&
                member.threadId === props.hostThreadId
              }
              canMention={props.canMention}
              onMention={props.onMention}
              onOpenMemberSession={props.onOpenMemberSession}
              onOpenFolderThread={props.onOpenFolderThread}
              onOpenMemberSettings={props.onOpenMemberSettings}
              onRemove={canRemove ? () => props.onRemoveMember(member) : null}
            />
          </li>
        );
      })}
    </ul>
  );
}
