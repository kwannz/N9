// 职责：房间成员会话页（/rooms/$roomId?env=...&member=... 或右侧成员抽屉）：合并成员工作状态头、线程 transcript 与直接对话 composer。
// 边界：复用现有 ChatView 线程渲染与普通用户 turn 通道；未初始化线程的成员可直接发首条消息自动建线程并投递。
import {
  roomProjectBinding,
  type EnvironmentId,
  type ProjectId,
  type RoomId,
  type RoomMember,
  type RoomSummary,
} from "@n9tools/contracts";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  isPendingRoomThreadId,
  roomMemberSessionState,
  roomMemberThreadIds,
  roomMountedFolders,
  type RoomMemberWorkStatus,
} from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { XIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { cn } from "../../lib/utils";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import ChatView from "../ChatView";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { botTemplateEnvironment, roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { roomMemberCurrentFolder } from "./roomContext.logic";

const ALWAYS_ALLOWED = Atom.make(true);

function workStatusLabel(status: RoomMemberWorkStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "not_started":
      return gt`Not started`;
    case "needs_attention":
      return gt`Needs attention`;
    case "working":
      return gt`Working`;
    case "stalled":
      return gt`Stalled`;
    case "failed":
      return gt`Failed`;
    case "completed":
      return gt`Completed`;
    case "idle":
      return gt`Idle`;
  }
}

function buildFirstMemberMessage(memberName: string, rawText: string): string {
  const trimmed = rawText.trim();
  const escaped = memberName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionPattern = new RegExp(`(^|\\s)@${escaped}(?=\\s|[.,;:!?，。；：！？]|$)`, "iu");
  return mentionPattern.test(trimmed) ? trimmed : `@${memberName} ${trimmed}`;
}

export function MemberSessionView(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly memberId: string;
  readonly initialSummary?: RoomSummary | undefined;
  readonly threadId?: string | null | undefined;
  /** True when mounted inside RoomMemberSessionDrawer over the room timeline. */
  readonly inDrawer?: boolean | undefined;
  /** Closes the containing drawer without navigating away from /rooms/$roomId. */
  readonly onClose?: (() => void) | undefined;
  /** Updates the selected folder thread in-place when inside a drawer. */
  readonly onSelectThread?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [firstDraft, setFirstDraft] = useState("");
  const [firstSending, setFirstSending] = useState(false);
  const [firstError, setFirstError] = useState<string | null>(null);
  const summaryQuery = useEnvironmentQuery(
    roomEnvironment.get({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const postMessage = useAtomCommand(roomEnvironment.postMessage, { reportFailure: false });
  const canPost = useAtomValue(
    roomEnvironment.postMessage?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const summary = summaryQuery.data ?? props.initialSummary ?? null;
  const listSummary = props.initialSummary ?? null;
  const room = summary?.room ?? null;
  const member =
    (summaryQuery.data?.members ?? listSummary?.members ?? [])
      .map((candidate) => {
        const listed = listSummary?.members.find((entry) => entry.memberId === candidate.memberId);
        if (listed === undefined) return candidate;
        return {
          ...candidate,
          ...(candidate.health === undefined && listed.health !== undefined
            ? { health: listed.health }
            : {}),
          ...(candidate.lastActivityAt === undefined && listed.lastActivityAt !== undefined
            ? { lastActivityAt: listed.lastActivityAt }
            : {}),
          ...(candidate.nextHeartbeatAt === undefined && listed.nextHeartbeatAt !== undefined
            ? { nextHeartbeatAt: listed.nextHeartbeatAt }
            : {}),
        };
      })
      .find((candidate) => candidate.kind === "bot" && candidate.memberId === props.memberId) ??
    null;

  if (summaryQuery.error !== null && summary === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="alert" className="max-w-sm text-destructive text-sm">
          {summaryQuery.error}
        </p>
        <Button size="compact" variant="outline" onClick={() => summaryQuery.refresh()}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  if (summary === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        <T>Loading the room…</T>
      </div>
    );
  }
  if (room === null || member === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p className="font-medium">
          <T>That member is not in this room.</T>
        </p>
        {props.onClose === undefined ? (
          <Button
            size="compact"
            variant="outline"
            render={
              <Link
                to="/rooms/$roomId"
                params={{ roomId: props.roomId }}
                search={{ env: props.environmentId }}
              />
            }
          >
            <T>Back to room</T>
          </Button>
        ) : (
          <Button size="compact" variant="outline" onClick={props.onClose}>
            <T>Close</T>
          </Button>
        )}
      </div>
    );
  }

  const session = roomMemberSessionState(member, snapshot);
  const mounts = roomMountedFolders(room);
  const labelForProject = (projectId: ProjectId): string =>
    mounts.length === 0
      ? m(msg("No folder"))
      : (snapshot?.projects.find((project) => project.id === projectId)?.title ?? projectId);
  const memberThreadIdSet = new Set(
    roomMemberThreadIds(member).filter((threadId) => !isPendingRoomThreadId(threadId)),
  );
  const routeThreadId =
    props.threadId != null && !isPendingRoomThreadId(props.threadId as RoomMember["threadId"])
      ? (props.threadId as RoomMember["threadId"])
      : null;
  const requestedThreadId =
    routeThreadId !== null && memberThreadIdSet.has(routeThreadId) ? routeThreadId : null;
  const threadOptions: Array<{
    readonly threadId: RoomMember["threadId"];
    readonly label: string;
  }> = [];
  const seenThreadIds = new Set<string>();
  const addThreadOption = (threadId: RoomMember["threadId"], projectId: ProjectId) => {
    if (isPendingRoomThreadId(threadId) || seenThreadIds.has(threadId)) return;
    seenThreadIds.add(threadId);
    threadOptions.push({ threadId, label: labelForProject(projectId) });
  };
  for (const thread of member.threads ?? []) addThreadOption(thread.threadId, thread.projectId);
  addThreadOption(
    member.threadId,
    mounts.length === 0 ? room.projectId : roomMemberCurrentFolder(member, room),
  );
  const activeThreadId = requestedThreadId ?? session.threadId;
  const activeSession =
    activeThreadId === null || activeThreadId === session.threadId
      ? session
      : roomMemberSessionState({ ...member, threadId: activeThreadId }, snapshot);
  const activeThreadState = activeSession.threadState;
  const activeFolderLabel =
    threadOptions.find((option) => option.threadId === activeThreadId)?.label ??
    (mounts.length === 0
      ? m(msg("No folder"))
      : labelForProject(roomMemberCurrentFolder(member, room)));
  const templateHead =
    member.templateId === undefined
      ? undefined
      : templatesQuery.data?.templates.find(
          (template) => template.templateId === member.templateId && template.status === "active",
        )?.headVersion;
  const updateAvailable =
    (member.sourceBotId ?? null) === null &&
    member.pinnedVersion !== undefined &&
    templateHead !== undefined &&
    templateHead > member.pinnedVersion;
  const statusLabel = workStatusLabel(activeSession.status, gt);
  const pendingApprovalCount = activeSession.pendingApprovalCount;
  const threadRef =
    activeThreadId === null ? null : scopeThreadRef(props.environmentId, activeThreadId);
  const openFullThread = () => {
    if (activeThreadId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId: activeThreadId },
    });
  };
  const panel: SideChatParentPanel | null =
    threadRef === null
      ? null
      : {
          hostRef: threadRef,
          openToolDiff: openFullThread,
          runShellCommand: openFullThread,
        };
  const disabledReason =
    room.archivedAt !== null
      ? gt`This room is archived. Direct messages are disabled.`
      : roomProjectBinding(room) !== "project"
        ? gt`This room is not bound to a project yet. Bind it to a project before continuing.`
        : summary.state.paused
          ? gt`This room is stopped. Resume it to send direct messages.`
          : null;

  const sendFirstMessage = async () => {
    const trimmed = firstDraft.trim();
    if (trimmed.length === 0 || firstSending || disabledReason !== null || !canPost) return;
    setFirstSending(true);
    setFirstError(null);
    const result = await postMessage({
      environmentId: props.environmentId,
      input: {
        roomId: props.roomId,
        text: buildFirstMemberMessage(member.name, trimmed),
      },
    });
    setFirstSending(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setFirstError(failure);
      return;
    }
    setFirstDraft("");
    summaryQuery.refresh();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 flex-col gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {props.inDrawer === true ? null : (
            <Button
              size="compact"
              variant="ghost"
              render={
                <Link
                  to="/rooms/$roomId"
                  params={{ roomId: props.roomId }}
                  search={{ env: props.environmentId }}
                />
              }
            >
              <T>Back to room</T>
            </Button>
          )}
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 font-semibold text-primary text-xs">
              {member.name.slice(0, 1).toUpperCase()}
            </span>
            <h1 className="min-w-0 flex-1 truncate font-semibold text-lg">{member.name}</h1>
            <span
              role="status"
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-3xs",
                activeSession.status === "needs_attention"
                  ? "bg-warning/15 text-warning-foreground"
                  : activeSession.status === "failed"
                    ? "bg-destructive/15 text-destructive"
                    : activeSession.status === "completed"
                      ? "bg-success/10 text-success-foreground"
                      : "bg-muted text-muted-foreground",
              )}
            >
              {statusLabel}
            </span>
          </span>
          {threadOptions.length > 1 ? (
            <Select
              value={activeThreadId ?? ""}
              onValueChange={(value) => {
                if (typeof value !== "string" || value === activeThreadId) return;
                if (props.onSelectThread !== undefined) {
                  props.onSelectThread(value);
                  return;
                }
                void navigate({
                  to: "/rooms/$roomId",
                  params: { roomId: props.roomId },
                  search: { env: props.environmentId, member: props.memberId, thread: value },
                  replace: true,
                });
              }}
            >
              <SelectTrigger size="sm" className="w-auto max-w-48" aria-label={m(msg("Folder"))}>
                <SelectValue>{activeFolderLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {threadOptions.map((option) => (
                  <SelectItem key={option.threadId} value={option.threadId}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {pendingApprovalCount > 0 && activeThreadId !== null ? (
            <Button
              size="compact"
              variant="outline"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: props.environmentId, threadId: activeThreadId }}
                />
              }
            >
              <span>{m(msg("Approval needed"))}</span>
              <span className="tabular-nums">{pendingApprovalCount}</span>
            </Button>
          ) : null}
          {activeThreadId === null ? null : (
            <Button
              size="compact"
              variant="outline"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: props.environmentId, threadId: activeThreadId }}
                />
              }
            >
              <T>Open full thread</T>
            </Button>
          )}
          {(member.sourceBotId ?? null) !== null ? (
            <Button
              size="compact"
              variant="outline"
              render={
                <Link
                  to="/bots/$botId/settings"
                  params={{ botId: member.sourceBotId! }}
                  search={{ env: props.environmentId }}
                />
              }
            >
              <T>Edit source Bot settings →</T>
            </Button>
          ) : null}
          <Button
            size="compact"
            variant="outline"
            render={
              <Link
                to="/rooms/$roomId"
                params={{ roomId: props.roomId }}
                search={{ env: props.environmentId, memberSettings: props.memberId }}
              />
            }
          >
            <T>Member settings</T>
          </Button>
          {props.onClose === undefined ? null : (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Close member session`}
              title={gt`Close member session`}
              onClick={props.onClose}
            >
              <XIcon aria-hidden />
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            {activeThreadState === null
              ? m(msg("No run yet"))
              : m(msg`Latest run: ${{ status: activeThreadState.status }}`)}
          </span>
          {activeThreadState?.lastError === null ||
          activeThreadState?.lastError === undefined ? null : (
            <span role="alert" className="max-w-64 truncate text-destructive">
              {activeThreadState.lastError}
            </span>
          )}
          <span>{activeFolderLabel}</span>
          {member.pinnedVersion === undefined ? null : (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
              {`v${member.pinnedVersion}`}
            </span>
          )}
          {updateAvailable ? (
            <span className="rounded-full bg-info/10 px-1.5 py-0.5 text-3xs text-info-foreground">
              <T>Update available</T>
            </span>
          ) : null}
        </div>
      </div>
      {activeThreadId === null ? (
        <div data-testid="member-initial-composer" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {disabledReason === null ? null : (
            <p
              role="status"
              className="border-b border-border/60 px-4 py-2 text-xs text-muted-foreground"
            >
              {disabledReason}
            </p>
          )}
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p className="font-medium text-sm">
              <T>
                Start a conversation with <Var>{member.name}</Var>
              </T>
            </p>
            <p className="max-w-sm text-muted-foreground text-xs">
              <T>Sending your first message automatically initializes this member session.</T>
            </p>
          </div>
          <div className="flex shrink-0 flex-col gap-2 border-t border-border/60 p-3">
            {firstError === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {firstError}
              </p>
            )}
            <div className="flex min-w-0 items-end gap-2">
              <Textarea
                className="min-w-0 flex-1"
                rows={2}
                value={firstDraft}
                disabled={firstSending || disabledReason !== null || !canPost}
                aria-label={gt`Message ${{ name: member.name }}`}
                placeholder={
                  disabledReason ?? gt`Send your first message to ${{ name: member.name }}…`
                }
                onChange={(event) => setFirstDraft(event.currentTarget.value)}
                onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void sendFirstMessage();
                  }
                }}
              />
              <Button
                size="sm"
                onClick={() => void sendFirstMessage()}
                disabled={
                  firstSending ||
                  disabledReason !== null ||
                  !canPost ||
                  firstDraft.trim().length === 0
                }
              >
                <T>Send</T>
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div data-side-chat-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
          {disabledReason === null ? null : (
            <p
              role="status"
              className="border-b border-border/60 px-4 py-2 text-xs text-muted-foreground"
            >
              {disabledReason}
            </p>
          )}
          <BackgroundThreadContext value>
            <ComposerHandleContext value={null}>
              <ChatView
                environmentId={props.environmentId}
                threadId={activeThreadId}
                routeKind="server"
                embedded={panel ?? undefined}
                composerDisabledReason={disabledReason}
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
      )}
    </div>
  );
}
