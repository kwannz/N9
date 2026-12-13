// 职责：房间上下文面板：固定四节摘要（每条结论/未决问题可展开出处并跳转）、置顶记事、成员未完成事项、bot 记事编辑器与会话轮换提示。
// 边界：只读 rooms.context / rooms.botNotes 两个读模型与置顶、记事命令；摘要解析结果只来自服务端预算内的文本。
// 不变量：未加载或加载失败不冒充为空摘要或空置顶；被移除成员不出现在分组、摘要工作项或轮换提示里；无法解析的出处不显示跳转。
import type { EnvironmentId, RoomId, RoomMember, RoomTimelineItem } from "@t4tools/contracts";
import { msg, T, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { RelativeTime } from "../RelativeTime";
import { BotNotesEditor } from "./BotNotesEditor";
import {
  filterSummaryUnits,
  handoffSummaryBody,
  parseRoomSummary,
  summaryUnitTarget,
  type ParsedRoomSummary,
  type SummarySection,
  type SummaryUnit,
} from "./roomContext.logic";
import { roomContextEnvironment } from "./roomContextAtoms";
import { RoomHandoffSummaryCapsule } from "./RoomHandoffCapsule";
import { RoomPinsEditor } from "./RoomPinsEditor";
import { RoomWorkLedgerSection } from "./RoomWorkLedgerSection";
import { roomTimelineTailKey } from "./roomTimeline.logic";
import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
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

export function RoomContextPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly canEdit: boolean;
  readonly onClose: () => void;
  readonly onJumpToTimeline: (messageId: string) => void;
  readonly onOpenThread: (threadId: string) => void;
}) {
  const m = useMessages();
  const contextAtom = roomContextEnvironment.context({
    environmentId: props.environmentId,
    input: { roomId: props.roomId },
  });
  const contextQuery = useEnvironmentQuery(contextAtom);
  const overview = contextQuery.data;
  const status = panelStatus({ hasData: overview !== null, error: contextQuery.error });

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
  const jumpableUnitIds = new Set<string>();
  for (const section of SECTION_ORDER) {
    for (const unit of visible.units[section]) {
      if (summaryUnitTarget(unit, { members: props.members, items: props.items }) !== null) {
        jumpableUnitIds.add(unit.id);
      }
    }
  }
  for (const unit of visible.units.excerpt) {
    if (summaryUnitTarget(unit, { members: props.members, items: props.items }) !== null) {
      jumpableUnitIds.add(unit.id);
    }
  }
  const botMembers = props.members.filter(
    (member) => member.kind === "bot" && member.botId !== null,
  );
  const hostName = props.members.find((member) => member.kind === "human")?.name ?? "";
  const rotation = overview?.rotations[0] ?? null;
  const rotationName =
    rotation === null
      ? null
      : (props.members.find((member) => member.memberId === rotation.memberId)?.name ??
        rotation.memberId);

  const jump = (unit: SummaryUnit) => {
    const target = summaryUnitTarget(unit, { members: props.members, items: props.items });
    if (target === null) return;
    if (target.kind === "timeline") props.onJumpToTimeline(target.messageId);
    else props.onOpenThread(target.threadId);
  };

  return (
    <aside className="flex w-80 min-w-64 shrink-0 flex-col overflow-y-auto border-l border-border/60 bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <h2 className="font-semibold text-sm">
          <T>Room context</T>
        </h2>
        <Button size="compact" variant="ghost" onClick={props.onClose}>
          <T>Close</T>
        </Button>
      </div>
      {contextQuery.error === null ? null : (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {contextQuery.error}
        </p>
      )}
      {rotation === null || rotationName === null ? null : (
        <p className="border-b border-border/60 bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
          {m(msg`${{ name: rotationName }} started a new session`)}{" "}
          <RelativeTime timestamp={rotation.lastRotationAt} />
          {overview !== null && overview.rotations.length > 1
            ? ` · ${m(msg`${{ count: overview.rotations.length }} members rotated`)}`
            : null}
        </p>
      )}
      <SummaryPanel
        parsed={visible}
        status={status}
        hasSummary={overview !== null && overview.summary !== null}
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
      />
      <RoomWorkLedgerSection
        ledger={overview?.ledger ?? null}
        members={props.members}
        status={status}
      />
      <section className="flex flex-col gap-3 px-4 py-3">
        <h3 className="font-medium text-sm">
          <T>Bot notes</T>
        </h3>
        {botMembers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No bot members yet.</T>
          </p>
        ) : (
          botMembers.map((bot) => (
            <BotNotesEditor
              key={bot.memberId}
              environmentId={props.environmentId}
              bot={bot}
              canEdit={props.canEdit}
            />
          ))
        )}
      </section>
    </aside>
  );
}

function SummaryPanel(props: {
  readonly parsed: ParsedRoomSummary;
  readonly status: PanelStatus;
  readonly hasSummary: boolean;
  readonly jump: (unit: SummaryUnit) => void;
  readonly jumpableUnitIds: ReadonlySet<string>;
}) {
  const m = useMessages();
  const { parsed } = props;
  return (
    <section className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Rolling summary</T>
        </h3>
        {parsed.covered === null ? null : (
          <span className="text-xs text-muted-foreground">
            {m(msg`Covered through message ${{ count: parsed.covered }}`)}
          </span>
        )}
      </div>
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
