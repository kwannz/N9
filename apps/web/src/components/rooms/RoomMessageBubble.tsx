// 职责：微信群聊风格房间时间线气泡组件：用户靠右、Bot 靠左、彩色头像、角色/Lead/模型徽章、5 分钟同作者合组、居中日期与系统胶囊、ChatMarkdown 与折叠工作过程条。
// 边界：纯渲染时间线单条项目；不发 RPC，不轮询。
import type {
  EnvironmentId,
  MessageId,
  RoomMember,
  RoomTimelineItem,
  ThreadId,
} from "@n9tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, FileCode2Icon, UserIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { ImpactFrame } from "../ImpactFrame";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { RoomHandoffCapsule } from "./RoomHandoffCapsule";
import { RoomRunTraceDisclosure } from "./RoomRunTraceDisclosure";
import {
  findMemberForAuthor,
  localCalendarDayKey,
  memberAvatarInitial,
  memberAvatarTone,
  shortModelName,
  timelineAuthorKey,
} from "./roomBubble.logic";

function DateSeparatorPill(props: { readonly iso: string }) {
  const gt = useGT();
  const [dayBounds] = useState(() => {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    return {
      todayKey: localCalendarDayKey(now.toISOString()),
      yesterdayKey: localCalendarDayKey(yesterday.toISOString()),
    };
  });
  const parsed = new Date(props.iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const itemKey = localCalendarDayKey(props.iso);
  const label =
    itemKey === dayBounds.todayKey
      ? gt`Today`
      : itemKey === dayBounds.yesterdayKey
        ? gt`Yesterday`
        : parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return (
    <div data-testid="room-date-separator" className="my-2 flex items-center justify-center">
      <span className="rounded-full bg-muted/80 px-3 py-0.5 text-muted-foreground text-xs">
        {label}
      </span>
    </div>
  );
}

export function RoomMessageBubble(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly item: RoomTimelineItem;
  readonly members: ReadonlyArray<RoomMember>;
  readonly mentionNames: ReadonlyArray<string>;
  readonly moderatorInstanceId: string | null;
  readonly groupedWithPrevious: boolean;
  readonly dateSeparatorIso: string | null;
  readonly ignored: boolean;
  readonly highlighted: boolean;
  readonly impactNonce: number;
  readonly canAccept: boolean;
  readonly memberName: (memberId: string) => string;
  readonly canOpenThread: (threadId: string, openable?: boolean | undefined) => boolean;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenMemberSession: (memberId: string, threadId?: ThreadId | null) => void;
  readonly onOpenFileInPanel?:
    | ((target: {
        readonly path: string;
        readonly line?: number | undefined;
        readonly endLine?: number | undefined;
      }) => void)
    | undefined;
  readonly onMentionClick?: ((name: string) => void) | undefined;
  readonly onAccept: (deliveryId: MessageId) => void;
  readonly onIgnore: (deliveryId: MessageId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { item } = props;

  if (item.type === "notice") {
    return (
      <div className="my-1.5 flex justify-center">
        <p
          data-testid="room-notice-capsule"
          className="rounded-full bg-muted px-3 py-1 text-center text-xs text-muted-foreground"
        >
          {item.kind === "handoff_limit"
            ? m(msg`Handed off ${{ count: item.handoffCount }} times. Reply to continue.`)
            : item.kind === "ask_expired"
              ? m(msg("A question expired without an answer."))
              : m(msg("The room is stopped. Reply to continue."))}
        </p>
      </div>
    );
  }

  if (item.type === "post") {
    const avatarSeed = timelineAuthorKey(item.author);
    return (
      <>
        {props.dateSeparatorIso === null ? null : (
          <DateSeparatorPill iso={props.dateSeparatorIso} />
        )}
        <div
          data-testid="room-status-post"
          className="mt-2 flex max-w-[min(85%,48rem)] items-start gap-2.5 self-start [content-visibility:auto]"
        >
          <span
            aria-hidden
            className={cn(
              "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full font-semibold text-xs",
              memberAvatarTone(avatarSeed),
            )}
          >
            {memberAvatarInitial(item.author.name)}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1 rounded-xl border border-border/60 border-s-2 border-s-info/60 bg-muted/25 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{item.author.name}</span>
              <span>{gt`posted a status`}</span>
              <RelativeTime timestamp={item.createdAt} />
            </div>
            <ChatMarkdown
              text={item.text}
              cwd={props.cwd}
              environmentId={props.environmentId}
              mentionNames={props.mentionNames}
              onMentionClick={props.onMentionClick}
              onOpenFileInPanel={props.onOpenFileInPanel}
              className="text-xs text-foreground"
            />
          </div>
        </div>
      </>
    );
  }

  if (item.type === "proposal") {
    return (
      <div
        data-testid="room-proposal-card"
        className={cn(
          "mt-2 max-w-[min(85%,48rem)] self-start rounded-xl border p-3 text-sm",
          props.ignored
            ? "border-border/60 bg-muted/30 opacity-70"
            : "border-warning/40 bg-warning/10",
        )}
      >
        <p className="font-medium">
          {m(
            msg`${{ from: item.delivery.author.name }} proposes a ${{ to: props.memberName(item.delivery.targetMemberId) }} request`,
          )}
        </p>
        <p className="mt-1 whitespace-pre-wrap text-foreground/90">{item.delivery.text}</p>
        {item.delivery.handoff === undefined ? null : (
          <div className="mt-1.5">
            <RoomHandoffCapsule
              handoff={item.delivery.handoff}
              onOpenFile={props.onOpenFileInPanel}
            />
          </div>
        )}
        <div className="mt-2 flex items-center gap-1.5">
          <Button
            size="compact"
            disabled={!props.canAccept}
            onClick={() => props.onAccept(item.delivery.deliveryId)}
          >
            <T>Accept</T>
          </Button>
          <Button
            size="compact"
            variant="ghost"
            onClick={() => props.onIgnore(item.delivery.deliveryId)}
          >
            {props.ignored ? <T>Restore</T> : <T>Ignore</T>}
          </Button>
        </div>
      </div>
    );
  }

  const isBot = item.author.kind === "bot";
  const authorMember = findMemberForAuthor(props.members, item.author);
  const avatarSeed = timelineAuthorKey(item.author);
  const isLead =
    isBot &&
    props.moderatorInstanceId !== null &&
    authorMember?.instanceId !== undefined &&
    authorMember.instanceId === props.moderatorInstanceId;
  const modelLabel = isBot ? shortModelName(authorMember?.defaultModel?.model) : null;
  const threadOpenable = props.canOpenThread(item.threadId, item.openable);
  const openSession = () => {
    if (isBot && authorMember !== null) {
      props.onOpenMemberSession(authorMember.memberId, threadOpenable ? item.threadId : null);
      return;
    }
    if (threadOpenable) props.onOpenThread(item.threadId);
  };
  const showSessionButton = isBot ? authorMember !== null || threadOpenable : threadOpenable;
  const modifiedFiles = item.runSummary?.modifiedFiles ?? [];

  return (
    <>
      {props.dateSeparatorIso === null ? null : <DateSeparatorPill iso={props.dateSeparatorIso} />}
      <div
        data-room-message-id={item.messageId}
        data-message-side={isBot ? "left" : "right"}
        data-grouped={props.groupedWithPrevious ? "true" : undefined}
        className={cn(
          "relative flex w-full [content-visibility:auto]",
          props.groupedWithPrevious ? "mt-1" : "mt-3.5",
          isBot ? "justify-start" : "justify-end",
          props.highlighted &&
            "rounded-xl bg-accent/40 ring-1 ring-ring/40 motion-safe:animate-impact-hitstop",
        )}
      >
        <ImpactFrame nonce={props.highlighted ? props.impactNonce : 0} />
        <div
          className={cn(
            "flex min-w-0 items-start gap-2.5",
            isBot ? "max-w-[min(85%,48rem)] flex-row" : "max-w-[min(78%,42rem)] flex-row-reverse",
          )}
        >
          {props.groupedWithPrevious ? (
            <span aria-hidden className="w-8 shrink-0" />
          ) : isBot ? (
            <span
              aria-hidden
              className={cn(
                "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full font-semibold text-xs",
                memberAvatarTone(avatarSeed),
              )}
            >
              {memberAvatarInitial(item.author.name)}
            </span>
          ) : (
            <span
              aria-hidden
              className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary"
            >
              <UserIcon className="size-4" />
            </span>
          )}
          <div
            className={cn(
              "flex min-w-0 flex-1 flex-col gap-1",
              isBot ? "items-start" : "items-end",
            )}
          >
            {props.groupedWithPrevious ? null : (
              <div
                className={cn(
                  "flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground",
                  isBot ? "justify-start" : "justify-end",
                )}
              >
                <span className="font-medium text-foreground">{item.author.name}</span>
                {isLead ? (
                  <span className="rounded bg-primary/15 px-1.5 py-0.5 font-medium text-3xs text-primary">
                    <T>Lead</T>
                  </span>
                ) : null}
                {modelLabel !== null ? (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                    {modelLabel}
                  </span>
                ) : null}
                <RelativeTime timestamp={item.createdAt} />
                {showSessionButton ? (
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-muted-foreground hover:text-foreground"
                    onClick={openSession}
                  >
                    {isBot ? <T>Session</T> : <T>Open thread</T>}
                    <ArrowUpRightIcon className="size-3" aria-hidden />
                  </button>
                ) : null}
                <span className="sr-only">{gt`Room timeline message`}</span>
              </div>
            )}
            <div
              className={cn(
                "min-w-0 max-w-full border px-3.5 py-2 text-foreground",
                isBot
                  ? "rounded-2xl rounded-tl-sm border-border/70 bg-card shadow-2xs"
                  : "rounded-2xl rounded-tr-sm border-primary/20 bg-primary/10",
              )}
            >
              {isBot && item.runSummary !== undefined ? (
                <RoomRunTraceDisclosure
                  environmentId={props.environmentId}
                  threadId={item.threadId}
                  runSummary={item.runSummary}
                  onOpenSession={showSessionButton ? openSession : undefined}
                />
              ) : null}
              <ChatMarkdown
                text={item.text}
                cwd={props.cwd}
                environmentId={props.environmentId}
                mentionNames={props.mentionNames}
                onMentionClick={props.onMentionClick}
                onOpenFileInPanel={props.onOpenFileInPanel}
                className="text-foreground"
              />
              {isBot && modifiedFiles.length > 0 ? (
                <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-border/50 pt-1.5">
                  {modifiedFiles.slice(0, 8).map((filePath) =>
                    props.onOpenFileInPanel !== undefined ? (
                      <button
                        key={filePath}
                        type="button"
                        data-testid="room-modified-file-chip"
                        className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => props.onOpenFileInPanel?.({ path: filePath })}
                      >
                        <FileCode2Icon
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="truncate">{filePath}</span>
                      </button>
                    ) : (
                      <span
                        key={filePath}
                        className="inline-flex max-w-full items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                      >
                        <FileCode2Icon
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="truncate">{filePath}</span>
                      </span>
                    ),
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
