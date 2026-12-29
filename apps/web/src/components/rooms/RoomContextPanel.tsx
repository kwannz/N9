// 职责：房间上下文面板：固定四节摘要（每条结论/未决问题可展开出处并跳转）、置顶记事、成员未完成事项、投向本房间的定时任务、bot 心跳与记事编辑器、上下文块统计与会话轮换/摘要重建操作。
// 边界：只读 rooms.context / 定时任务订阅两个读模型与置顶、记事、心跳、摘要重建、成员轮换命令；摘要解析结果只来自服务端预算内的文本。
// 不变量：未加载或加载失败不冒充为空摘要或空置顶；被移除成员不出现在分组、摘要工作项或轮换提示里；无法解析的出处不显示跳转；写操作经 canEdit 与各自命令的 permissionAtom 门控。
import {
  roomProjectBinding,
  type EnvironmentId,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  roomInstanceMembers,
  isPendingRoomThreadId,
  roomThreadOpenable,
  type RoomInstanceMember,
} from "@n9tools/client-runtime/state/rooms";
import { msg, T, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState, type RefObject } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOwnerWindow, isElementOfAnyWindow } from "../../lib/ownerWindow";
import { useStableCallback } from "../../hooks/useStableCallback";
import { RelativeTime } from "../RelativeTime";
import { BotNotesEditor } from "./BotNotesEditor";
import {
  filterMemberRotations,
  filterSummaryUnits,
  handoffSummaryBody,
  parseRoomSummary,
  roomContextBlockMetrics,
  summaryUnitTarget,
  type ParsedRoomSummary,
  type RoomContextBlockMetrics,
  type SummarySection,
  type SummaryUnit,
} from "./roomContext.logic";
import { roomContextEnvironment } from "./roomContextAtoms";
import { MemberInstanceEditor } from "./MemberInstanceEditor";
import { RoomOrchestrationSection } from "./RoomOrchestrationSection";
import { RoomHandoffSummaryCapsule } from "./RoomHandoffCapsule";
import { RoomFoldersSection } from "./RoomFoldersSection";
import { RoomHeartbeatEditor } from "./RoomHeartbeatEditor";
import { RoomPinsEditor } from "./RoomPinsEditor";
import { RoomScheduledTasksSection } from "./RoomScheduledTasksSection";
import { RoomWorkLedgerSection } from "./RoomWorkLedgerSection";
import { roomTimelineTailKey } from "./roomTimeline.logic";
import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
import { botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { Button } from "../ui/button";

const SECTION_ORDER: ReadonlyArray<SummarySection> = [
  "goal",
  "conclusions",
  "questions",
  "members",
];

type PanelStatus = "loading" | "failed" | "ready";

const panelStatus = (input: {
  readonly hasData: boolean;
  readonly error: string | null;
}): PanelStatus => (input.hasData ? "ready" : input.error === null ? "loading" : "failed");

export type RoomContextRoom = Pick<
  Room,
  "id" | "projectId" | "folders" | "replyPolicy" | "handoffLimit"
> &
  Partial<
    Pick<
      Room,
      | "mountedFolders"
      | "isZeroFolder"
      | "orchestration"
      | "runtimeModeCeiling"
      | "hostThreadRuntimeMode"
      | "hasHostThread"
      | "projectBinding"
      | "paused"
    >
  > & {
    readonly hostThreadId?: Room["hostThreadId"] | null;
  };

const ALWAYS_ALLOWED = Atom.make(true);

export function RoomContextPanel(props: {
  readonly id?: string;
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly room: RoomContextRoom;
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly canEdit: boolean;
  readonly embedded?: boolean | undefined;
  readonly discardPendingPinRemoval?:
    | RefObject<((roomId: RoomId) => (() => void) | null) | null>
    | undefined;
  readonly compact?: boolean | undefined;
  readonly fallbackFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly onClose: () => void;
  readonly onJumpToTimeline: (messageId: string) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenMemberSession?: ((memberId: string) => void) | undefined;
  readonly onRemoveMember?: ((member: RoomInstanceMember) => void) | undefined;
  readonly focusMemberId?: string | null | undefined;
}) {
  const m = useMessages();
  const rebuildSummary = useAtomCommand(roomContextEnvironment.rebuildSummary, {
    reportFailure: false,
  });
  const [rebuildBusy, setRebuildBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const ownerWindow = useOwnerWindow();
  const titleId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  const closePanel = useStableCallback(props.onClose);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- focuses the compact drawer on open, closes it on Escape, and restores focus to its trigger
  useEffect(() => {
    if (!props.compact || props.embedded) return;
    const panel = panelRef.current;
    if (panel === null) return;
    const previousFocus = panel.ownerDocument.activeElement;
    panel.focus();
    const focusableElements = () => [
      ...panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closePanel();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = panel.ownerDocument.activeElement;
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown);
      if (
        previousFocus !== null &&
        isElementOfAnyWindow(previousFocus) &&
        previousFocus.isConnected &&
        "focus" in previousFocus &&
        typeof previousFocus.focus === "function"
      ) {
        previousFocus.focus();
      } else {
        props.fallbackFocusRef?.current?.focus();
      }
    };
  }, [closePanel, ownerWindow, props.compact, props.embedded, props.fallbackFocusRef]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- focuses the member editor that the member session's settings action requested
  useEffect(() => {
    if (props.focusMemberId === undefined || props.focusMemberId === null) return;
    const panel = panelRef.current;
    if (panel === null) return;
    const target = [...panel.querySelectorAll<HTMLElement>("[data-member-editor-id]")].find(
      (element) => element.dataset.memberEditorId === props.focusMemberId,
    );
    if (target === undefined) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }, [props.focusMemberId]);
  const contextAtom = roomContextEnvironment.context({
    environmentId: props.environmentId,
    input: { roomId: props.roomId },
  });
  const contextQuery = useEnvironmentQuery(contextAtom);
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const templateById = new Map(
    (templatesQuery.data?.templates ?? []).map((template) => [template.templateId, template]),
  );
  const overview = contextQuery.data;
  const status = panelStatus({ hasData: overview !== null, error: contextQuery.error });
  const blockMetrics = roomContextBlockMetrics({
    contextBlockBytes: overview?.contextBlockBytes,
    droppedItems: overview?.droppedItems,
  });
  const canRebuildSummary = useAtomValue(
    roomContextEnvironment.rebuildSummary.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const projectBound = roomProjectBinding(props.room) === "project";
  const canEditSummary = props.canEdit && canRebuildSummary && projectBound;
  const canEditMembers = props.canEdit && projectBound;
  const rebuild = async () => {
    if (!canEditSummary || rebuildBusy) return;
    setRebuildBusy(true);
    setActionError(null);
    const result = await rebuildSummary({
      environmentId: props.environmentId,
      input: { roomId: props.roomId },
    });
    setRebuildBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  // No timer: a new room delivery (the tail key) and the window coming back are the events that
  // can change this panel. The stored summary row is bounded, so each read stays cheap.
  useRoomSnapshotRefresh({
    signature: roomTimelineTailKey(props.items),
    refresh: contextQuery.refresh,
  });

  // The stored summary is capped at roomSummaryBytes, so parsing it stays bounded by construction.
  const parsed = parseRoomSummary(overview?.summary?.text ?? "");
  // The stored row is rebuilt lazily; drop work units the live ledger says are gone. Until the
  // context read lands there is no live view to compare against, so keep the stored text intact.
  const visible =
    overview === null
      ? parsed
      : filterSummaryUnits({ parsed, members: props.members, ledger: overview.ledger });
  const threadCanOpen = (threadId: string) => roomThreadOpenable(threadId, props.room);
  const targetJumpable = (target: NonNullable<ReturnType<typeof summaryUnitTarget>>) =>
    target.kind === "timeline"
      ? !isPendingRoomThreadId(target.threadId)
      : threadCanOpen(target.threadId);
  const jumpableUnitIds = new Set<string>();
  for (const section of SECTION_ORDER) {
    for (const unit of visible.units[section]) {
      const target = summaryUnitTarget(unit, { members: props.members, items: props.items });
      if (target !== null && targetJumpable(target)) {
        jumpableUnitIds.add(unit.id);
      }
    }
  }
  for (const unit of visible.units.excerpt) {
    const target = summaryUnitTarget(unit, { members: props.members, items: props.items });
    if (target !== null && targetJumpable(target)) {
      jumpableUnitIds.add(unit.id);
    }
  }
  const botMembers = roomInstanceMembers(props.members);
  const hostName = props.members.find((member) => member.kind === "human")?.name ?? "";
  const rotations = filterMemberRotations(overview?.rotations ?? [], props.members);
  const rotation = rotations[0] ?? null;
  const rotationName =
    rotation === null
      ? null
      : (props.members.find((member) => member.memberId === rotation.memberId)?.name ?? null);

  const jump = (unit: SummaryUnit) => {
    const target = summaryUnitTarget(unit, { members: props.members, items: props.items });
    if (target === null || !targetJumpable(target)) return;
    if (target.kind === "timeline") props.onJumpToTimeline(target.messageId);
    else props.onOpenThread(target.threadId);
  };

  const body = (
    <>
      {contextQuery.error === null ? null : (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {contextQuery.error}
        </p>
      )}
      {actionError === null ? null : (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {actionError}
        </p>
      )}
      {rotation === null || rotationName === null ? null : (
        <p className="border-b border-border/60 bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
          {m(msg`${{ name: rotationName }} started a new session`)}{" "}
          <RelativeTime timestamp={rotation.lastRotationAt} />
          {rotations.length > 1
            ? ` · ${m(msg`${{ count: rotations.length }} members rotated`)}`
            : null}
        </p>
      )}
      <RoomFoldersSection
        environmentId={props.environmentId}
        room={props.room}
        canEdit={props.canEdit}
      />
      <RoomOrchestrationSection
        environmentId={props.environmentId}
        room={props.room}
        members={botMembers}
        canEdit={props.canEdit}
      />
      <SummaryPanel
        parsed={visible}
        status={status}
        hasSummary={overview !== null && overview.summary !== null}
        blockMetrics={blockMetrics}
        canEdit={canEditSummary}
        rebuilding={rebuildBusy}
        onRebuild={() => void rebuild()}
        jump={jump}
        jumpableUnitIds={jumpableUnitIds}
      />
      <RoomPinsEditor
        environmentId={props.environmentId}
        roomId={props.roomId}
        board={overview?.pins ?? null}
        status={status}
        authorName={hostName}
        canEdit={props.canEdit}
        discardPendingRemoval={props.discardPendingPinRemoval}
      />
      <RoomWorkLedgerSection
        ledger={overview?.ledger ?? null}
        members={props.members}
        status={status}
      />
      <RoomScheduledTasksSection environmentId={props.environmentId} roomId={props.roomId} />
      <section className="flex flex-col gap-3 px-4 py-3">
        <h3 className="font-medium text-sm">
          <T>Members</T>
        </h3>
        {botMembers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No bot members yet.</T>
          </p>
        ) : (
          botMembers.map((member) => (
            <div
              key={member.memberId}
              data-member-editor-id={member.memberId}
              tabIndex={-1}
              className="flex flex-col gap-2 rounded-md border border-border/60 p-2 outline-none"
            >
              <MemberInstanceEditor
                environmentId={props.environmentId}
                roomId={props.roomId}
                room={props.room}
                member={member}
                template={
                  member.templateId === undefined
                    ? null
                    : (templateById.get(member.templateId) ?? null)
                }
                canEdit={canEditMembers}
                onOpenMemberSession={
                  props.onOpenMemberSession === undefined
                    ? undefined
                    : () => props.onOpenMemberSession?.(member.memberId)
                }
                onRemove={
                  props.onRemoveMember === undefined || !projectBound
                    ? undefined
                    : () => props.onRemoveMember?.(member)
                }
              />
              <RoomHeartbeatEditor
                environmentId={props.environmentId}
                roomId={props.roomId}
                member={member}
                canEdit={canEditMembers}
              />
              <div className="flex flex-col gap-1">
                <p className="font-medium text-3xs text-muted-foreground uppercase tracking-wide">
                  <T>MEMORY.md · Bot notes</T>
                </p>
                <BotNotesEditor
                  environmentId={props.environmentId}
                  roomId={props.roomId}
                  instanceId={member.instanceId}
                  name={member.name}
                  canEdit={props.canEdit}
                />
              </div>
            </div>
          ))
        )}
      </section>
    </>
  );

  if (props.embedded) {
    return <div className="flex min-w-0 flex-1 flex-col">{body}</div>;
  }

  return (
    <aside
      ref={panelRef}
      id={props.id}
      role={props.compact ? "dialog" : undefined}
      aria-modal={props.compact ? true : undefined}
      aria-labelledby={props.compact ? titleId : undefined}
      tabIndex={props.compact ? -1 : undefined}
      className={
        props.compact
          ? "flex w-80 max-w-full min-w-0 shrink-0 flex-col overflow-y-auto border-l border-border/60 bg-background outline-none"
          : "flex w-80 min-w-64 shrink-0 flex-col overflow-y-auto border-l border-border/60 bg-background"
      }
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <h2 id={titleId} className="font-semibold text-sm">
          <T>Room context</T>
        </h2>
        <Button size="compact" variant="ghost" onClick={props.onClose}>
          <T>Close</T>
        </Button>
      </div>
      {body}
    </aside>
  );
}

function SummaryPanel(props: {
  readonly parsed: ParsedRoomSummary;
  readonly status: PanelStatus;
  readonly hasSummary: boolean;
  readonly blockMetrics: RoomContextBlockMetrics;
  readonly canEdit: boolean;
  readonly rebuilding: boolean;
  readonly onRebuild: () => void;
  readonly jump: (unit: SummaryUnit) => void;
  readonly jumpableUnitIds: ReadonlySet<string>;
}) {
  const m = useMessages();
  const { parsed } = props;
  return (
    <section className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Rolling summary</T>
        </h3>
        <div className="flex min-w-0 items-center gap-2">
          {parsed.covered === null ? null : (
            <span className="text-xs text-muted-foreground">
              {m(msg`Covered through message ${{ count: parsed.covered }}`)}
            </span>
          )}
          <Button
            size="compact"
            variant="outline"
            disabled={!props.canEdit || props.rebuilding || props.status === "loading"}
            onClick={props.onRebuild}
          >
            {props.rebuilding ? <T>Rebuilding…</T> : <T>Rebuild summary</T>}
          </Button>
        </div>
      </div>
      {props.blockMetrics.contextBlockBytes === null &&
      props.blockMetrics.droppedItems === null ? null : (
        <p className="text-xs text-muted-foreground" data-room-context-block-metrics>
          {props.blockMetrics.contextBlockBytes === null
            ? null
            : m(msg`Context block: ${{ bytes: props.blockMetrics.contextBlockBytes }} bytes`)}
          {props.blockMetrics.contextBlockBytes !== null && props.blockMetrics.droppedItems !== null
            ? " · "
            : null}
          {props.blockMetrics.droppedItems === null
            ? null
            : m(msg`${{ count: props.blockMetrics.droppedItems }} items dropped`)}
        </p>
      )}
      {props.status === "loading" ? (
        <p className="text-xs text-muted-foreground" role="status">
          <T>Loading the room context…</T>
        </p>
      ) : props.status === "failed" ? (
        <p className="text-xs text-muted-foreground">
          <T>The room context could not be loaded. Retry when the connection is back.</T>
        </p>
      ) : (
        <>
          {parsed.lastMessageId === null ? null : (
            <p className="break-all text-xs text-muted-foreground">
              {m(msg`Watermark: ${{ message: parsed.lastMessageId }}`)}
            </p>
          )}
          {!props.hasSummary && parsed.covered === null ? (
            <p className="text-xs text-muted-foreground">
              <T>No summary yet. One is assembled as the room accumulates messages.</T>
            </p>
          ) : (
            <>
              {SECTION_ORDER.map((section) => (
                <SummarySectionView
                  key={section}
                  section={section}
                  units={parsed.units[section]}
                  jump={props.jump}
                  jumpableUnitIds={props.jumpableUnitIds}
                />
              ))}
              {parsed.units.excerpt.length === 0 ? null : (
                <details className="rounded-md border border-border/60 px-2.5 py-1.5">
                  <summary className="cursor-pointer text-xs font-medium">
                    <T>Source excerpts</T>
                  </summary>
                  <ul className="mt-1 flex flex-col gap-1">
                    {parsed.units.excerpt.map((unit) => (
                      <SummaryUnitRow
                        key={unit.id}
                        unit={unit}
                        jump={props.jump}
                        jumpableUnitIds={props.jumpableUnitIds}
                      />
                    ))}
                  </ul>
                </details>
              )}
              {parsed.omitted === 0 ? null : (
                <p className="text-xs text-muted-foreground">
                  {m(msg`${{ count: parsed.omitted }} summary items omitted`)}
                </p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function SummarySectionView(props: {
  readonly section: SummarySection;
  readonly units: ReadonlyArray<SummaryUnit>;
  readonly jump: (unit: SummaryUnit) => void;
  readonly jumpableUnitIds: ReadonlySet<string>;
}) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="font-medium text-xs">
        <SectionTitle section={props.section} />
      </h4>
      {props.units.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>None.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {props.units.map((unit) => (
            <SummaryUnitRow
              key={unit.id}
              unit={unit}
              jump={props.jump}
              jumpableUnitIds={props.jumpableUnitIds}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function SectionTitle(props: { readonly section: SummarySection }) {
  switch (props.section) {
    case "goal":
      return <T>Goal and status</T>;
    case "conclusions":
      return <T>Settled conclusions</T>;
    case "questions":
      return <T>Open questions</T>;
    case "members":
      return <T>Members at work</T>;
    case "excerpt":
      return <T>Source excerpts</T>;
  }
}

function SummaryUnitRow(props: {
  readonly unit: SummaryUnit;
  readonly jump: (unit: SummaryUnit) => void;
  readonly jumpableUnitIds: ReadonlySet<string>;
}) {
  const m = useMessages();
  const handoff = props.unit.section === "conclusions" ? handoffSummaryBody(props.unit.body) : null;
  const sourceButton =
    props.unit.pointer === null || !props.jumpableUnitIds.has(props.unit.id) ? null : (
      <button
        type="button"
        className="mt-1 cursor-pointer rounded-sm text-xs text-primary hover:underline"
        onClick={() => props.jump(props.unit)}
      >
        {m(msg("Open source message"))}
      </button>
    );
  if (handoff !== null) {
    return (
      <li className="flex flex-col">
        <RoomHandoffSummaryCapsule done={handoff.done} nextStep={handoff.nextStep} />
        {sourceButton}
      </li>
    );
  }
  return (
    <li>
      <details className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5">
        <summary className="cursor-pointer break-words text-xs">{props.unit.label}</summary>
        <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
          {props.unit.body}
        </p>
        {sourceButton}
      </details>
    </li>
  );
}
