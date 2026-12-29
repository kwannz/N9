// 职责：时间线底部零轮询流式工作态气泡：订阅当前活跃成员线程，展示阶段、最近活跃工具与流式 Markdown，落盘后按 messageId 去重。
// 边界：只订阅 active 成员线程；严禁使用持续重绘高耗 GPU CSS 动画（状态点使用静态色块与文字）。
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  RoomMember,
  RuntimeRequestId,
  ThreadId,
} from "@n9tools/contracts";
import { isPendingRoomThreadId, roomMemberThreadState } from "@n9tools/client-runtime/state/rooms";
import { derivePendingThreadRequests } from "@n9tools/client-runtime/state/thread-requests";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, ShieldAlertIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { memberAvatarInitial, memberAvatarTone, shortModelName } from "./roomBubble.logic";
import { roomCommandFailure } from "./roomCommandResult";

const TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

function liveToolLabel(item: OrchestrationV2TurnItem, gt: ReturnType<typeof useGT>): string {
  if (item.title !== null && item.title.trim().length > 0) return item.title.trim();
  switch (item.type) {
    case "command_execution":
      return item.input.split("\n")[0]?.trim() || gt`Shell command`;
    case "file_change":
      return item.fileName;
    case "file_search":
      return item.pattern ? gt`Search ${{ pattern: item.pattern }}` : gt`File search`;
    case "web_search":
      return item.patterns?.[0] ? gt`Web search ${{ query: item.patterns[0] }}` : gt`Web search`;
    case "dynamic_tool":
      return item.toolName ?? gt`Tool call`;
    case "subagent":
      return item.prompt.slice(0, 60);
    default:
      return item.type;
  }
}

const LIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function LiveMemberWorkingBubble(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly member: RoomMember;
  readonly threadId: ThreadId;
  readonly isLead: boolean;
  readonly canRespondApproval: boolean;
  readonly mentionNames: ReadonlyArray<string>;
  readonly persistedMessageIds: ReadonlySet<string>;
  readonly onOpenMemberSession: (memberId: string, threadId: ThreadId) => void;
  readonly onOpenFileInPanel?:
    | ((target: {
        readonly path: string;
        readonly line?: number | undefined;
        readonly endLine?: number | undefined;
      }) => void)
    | undefined;
}) {
  const gt = useGT();
  const threadState = useEnvironmentThread(props.environmentId, props.threadId);
  const respondApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [respondingId, setRespondingId] = useState<RuntimeRequestId | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const projection = Option.getOrNull(threadState.data);
  const pendingApprovals =
    projection === null ? [] : derivePendingThreadRequests(projection).approvals;
  const activeRunId =
    projection?.runs.findLast((run) => LIVE_RUN_STATUSES.has(run.status))?.id ?? null;
  const runItems =
    activeRunId === null
      ? []
      : (projection?.turnItems ?? []).filter((item) => item.runId === activeRunId);

  const toolItems = runItems.filter((item) => TOOL_ITEM_TYPES.has(item.type));
  const recentTools = toolItems.slice(-3);
  const runningTool = toolItems.some(
    (item) => item.status === "running" || item.status === "pending",
  );
  const streamingMessage =
    (projection?.messages ?? []).findLast(
      (message) =>
        message.role === "assistant" &&
        (message.streaming || (activeRunId !== null && message.runId === activeRunId)) &&
        !props.persistedMessageIds.has(message.id),
    ) ?? null;

  // When the run is already settled and its message has landed in rooms.timeline, avoid duplicate flash.
  if (
    activeRunId === null &&
    streamingMessage === null &&
    pendingApprovals.length === 0 &&
    props.member.health !== "working"
  ) {
    return null;
  }

  const handleApprovalDecision = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    if (!props.canRespondApproval || respondingId !== null) return;
    setRespondingId(requestId);
    setApprovalError(null);
    const result = await respondApproval({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        requestId,
        decision,
      },
    });
    setRespondingId(null);
    const failure = roomCommandFailure(result);
    if (failure !== null) setApprovalError(failure);
  };

  const phaseLabel =
    pendingApprovals.length > 0
      ? gt`Waiting for approval…`
      : streamingMessage !== null && streamingMessage.text.trim().length > 0
        ? gt`Responding…`
        : runningTool
          ? gt`Running tool…`
          : gt`Thinking…`;
  const avatarSeed = String(props.member.botId ?? props.member.memberId);
  const modelLabel = shortModelName(props.member.defaultModel?.model);

  return (
    <div
      data-testid="room-live-member-bubble"
      data-live-member={props.member.memberId}
      className="mt-3.5 flex w-full justify-start"
    >
      <div className="flex min-w-0 max-w-[min(85%,48rem)] flex-row items-start gap-2.5">
        <span
          aria-hidden
          className={cn(
            "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full font-semibold text-xs",
            memberAvatarTone(avatarSeed),
          )}
        >
          {memberAvatarInitial(props.member.name)}
        </span>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{props.member.name}</span>
            {props.isLead ? (
              <span className="rounded bg-primary/15 px-1.5 py-0.5 font-medium text-3xs text-primary">
                <T>Lead</T>
              </span>
            ) : null}
            {modelLabel !== null ? (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                {modelLabel}
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1 text-info-foreground">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
              <span>{phaseLabel}</span>
            </span>
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-muted-foreground hover:text-foreground"
              onClick={() => props.onOpenMemberSession(props.member.memberId, props.threadId)}
            >
              <T>Session</T>
              <ArrowUpRightIcon className="size-3" aria-hidden />
            </button>
          </div>
          <div className="min-w-0 max-w-full rounded-2xl rounded-tl-sm border border-info/30 bg-card px-3.5 py-2 text-foreground shadow-2xs">
            {recentTools.length > 0 ? (
              <ul className="mb-1.5 flex flex-col gap-0.5 border-b border-border/50 pb-1.5 text-xs text-muted-foreground">
                {recentTools.map((tool) => (
                  <li key={tool.id} className="flex min-w-0 items-center gap-1.5">
                    {tool.status === "completed" ? (
                      <CheckIcon className="size-3 shrink-0 text-success-foreground" aria-hidden />
                    ) : (
                      <TerminalIcon className="size-3 shrink-0 text-info-foreground" aria-hidden />
                    )}
                    <span className="min-w-0 truncate">{liveToolLabel(tool, gt)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {streamingMessage !== null && streamingMessage.text.trim().length > 0 ? (
              <ChatMarkdown
                text={streamingMessage.text}
                cwd={props.cwd}
                environmentId={props.environmentId}
                isStreaming
                streamingId={streamingMessage.id}
                mentionNames={props.mentionNames}
                onOpenFileInPanel={props.onOpenFileInPanel}
                className="text-foreground"
              />
            ) : (
              <p className="text-xs text-muted-foreground">{phaseLabel}</p>
            )}
            {pendingApprovals.length > 0 ? (
              <div
                data-testid="room-inline-approvals"
                className="mt-2 flex flex-col gap-2 border-t border-warning/40 pt-2"
              >
                {pendingApprovals.map((approval) => {
                  const isLive = approval.responseCapability === "live";
                  const busy = respondingId === approval.requestId;
                  return (
                    <div
                      key={approval.requestId}
                      data-testid="room-inline-approval-card"
                      className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/10 p-2 text-xs"
                    >
                      <div className="flex items-start gap-1.5 font-medium text-foreground">
                        <ShieldAlertIcon
                          className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
                          aria-hidden
                        />
                        <span className="min-w-0 break-words">
                          {approval.detail || approval.requestKind}
                        </span>
                      </div>
                      {approval.reason ? (
                        <p className="text-muted-foreground">{approval.reason}</p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="compact"
                          disabled={!props.canRespondApproval || !isLive || busy}
                          onClick={() => void handleApprovalDecision(approval.requestId, "accept")}
                        >
                          <T>Approve</T>
                        </Button>
                        <Button
                          size="compact"
                          variant="outline"
                          disabled={!props.canRespondApproval || !isLive || busy}
                          onClick={() => void handleApprovalDecision(approval.requestId, "decline")}
                        >
                          <T>Deny</T>
                        </Button>
                      </div>
                    </div>
                  );
                })}
                {approvalError === null ? null : (
                  <p role="alert" className="text-xs text-destructive">
                    {approvalError}
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function RoomLiveMemberBubbles(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly members: ReadonlyArray<RoomMember>;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly moderatorInstanceId: string | null;
  readonly canRespondApproval?: boolean | undefined;
  readonly mentionNames: ReadonlyArray<string>;
  readonly persistedMessageIds: ReadonlySet<string>;
  readonly onOpenMemberSession: (memberId: string, threadId: ThreadId) => void;
  readonly onOpenFileInPanel?:
    | ((target: {
        readonly path: string;
        readonly line?: number | undefined;
        readonly endLine?: number | undefined;
      }) => void)
    | undefined;
}) {
  const activeMembers = props.members.flatMap((member) => {
    if (member.kind !== "bot") return [];
    const threadState = roomMemberThreadState(props.snapshot, member);
    const active =
      threadState?.active === true || member.health === "working" || member.health === "waiting";
    if (!active || isPendingRoomThreadId(member.threadId)) return [];
    return [{ member, threadId: member.threadId }];
  });

  if (activeMembers.length === 0) return null;

  return (
    <>
      {activeMembers.map(({ member, threadId }) => (
        <LiveMemberWorkingBubble
          key={`${member.memberId}:${threadId}`}
          environmentId={props.environmentId}
          cwd={props.cwd}
          member={member}
          threadId={threadId}
          isLead={
            props.moderatorInstanceId !== null &&
            member.instanceId !== undefined &&
            member.instanceId === props.moderatorInstanceId
          }
          canRespondApproval={props.canRespondApproval ?? true}
          mentionNames={props.mentionNames}
          persistedMessageIds={props.persistedMessageIds}
          onOpenMemberSession={props.onOpenMemberSession}
          onOpenFileInPanel={props.onOpenFileInPanel}
        />
      ))}
    </>
  );
}
