/**
 * 职责：Nitro 端房间上下文只读视图：摘要四节（出处可跳到成员线程）、置顶记事删除与未完成事项。
 * 边界：只渲染 rooms.context 读模型与传入的时间线；写入口只有受 canEdit 门控的删置顶。
 * 核心不变量：被移除成员的条目与失效指针不显示；无法解析出处的条目不给跳转；待删除的置顶先本地隐藏。
 */
import { roomOrchestration } from "@n9tools/client-runtime/state/rooms";
import type { Room, RoomContextOverview, RoomMember, RoomTimelineItem } from "@n9tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  filterSummaryUnits,
  groupWorkLedger,
  parseRoomSummary,
  summaryTargetOpenable,
  summaryUnitTarget,
  type SummarySection,
  type SummaryUnit,
} from "./roomContext.logic.ts";

const SECTION_ORDER: ReadonlyArray<SummarySection> = [
  "goal",
  "conclusions",
  "questions",
  "members",
];

function engineModeText(
  mode: "free_form" | "moderated" | "round_robin",
  resolve: ReturnType<typeof useMessages>,
): string {
  if (mode === "moderated") return resolve(msg("Moderated"));
  if (mode === "round_robin") return resolve(msg("Round robin"));
  return resolve(msg("Free form"));
}

export function RoomContextReadOnly(props: {
  readonly overview: RoomContextOverview | null;
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  /** Opens a summary source's member thread; the only jump a phone offers. */
  readonly onOpenThread: (threadId: string) => void;
  readonly canEdit?: boolean;
  readonly onRemovePin?: (pinId: string) => void;
  /** Pins hidden while their 4s undo bar is open. */
  readonly pendingRemovedPinIds?: ReadonlySet<string>;
  readonly room?: Pick<Room, "orchestration" | "replyPolicy" | "handoffLimit"> & {
    readonly hostThreadId?: string | null | undefined;
    readonly hasHostThread?: boolean | null | undefined;
  };
}) {
  const orchestration = props.room === undefined ? null : roomOrchestration(props.room);
  const m = useMessages();
  const theme = useTheme();
  const parsed = parseRoomSummary(props.overview?.summary?.text ?? "");
  // The stored summary is rebuilt lazily; drop work units the live ledger says are gone.
  const visible =
    props.overview === null
      ? parsed
      : filterSummaryUnits({
          parsed,
          members: props.members,
          ledger: props.overview.ledger,
        });
  const groups = groupWorkLedger(props.overview?.ledger ?? { items: [] }, props.members);
  const pins = (props.overview?.pins.pins ?? []).filter(
    (pin) => props.pendingRemovedPinIds?.has(pin.pinId) !== true,
  );
  const reachableTarget = (unit: SummaryUnit) => {
    const target = summaryUnitTarget(unit, { members: props.members, items: props.items });
    return summaryTargetOpenable(target, props.room ?? {}) ? target : null;
  };
  const openSource = (unit: SummaryUnit) => {
    const target = reachableTarget(unit);
    if (target !== null) props.onOpenThread(target.threadId);
  };
  const reachable = (unit: SummaryUnit) => reachableTarget(unit) !== null;

  return (
    <View
      layout={{ gap: 8, padding: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
        {m(msg("Room context"))}
      </Text>
      {orchestration === null ? null : (
        <View layout={{ gap: 4 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
            {m(msg("Orchestration"))}
          </Text>
          {orchestration.mode === "router" ? (
            <>
              <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                {m(msg("Router"))}
              </Text>
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {orchestration.replyPolicy === "mentions"
                  ? m(msg("Only @-mentioned bots"))
                  : m(msg("Every bot member"))}
              </Text>
            </>
          ) : (
            <>
              <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                {`${m(msg("Group engine"))} · ${engineModeText(orchestration.engineMode, m)}`}
              </Text>
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {orchestration.moderatorInstanceId === null
                  ? m(msg("No moderator"))
                  : m(
                      msg`Moderator: ${{ name: props.members.find((member) => member.instanceId === orchestration.moderatorInstanceId)?.name ?? orchestration.moderatorInstanceId }}`,
                    )}
              </Text>
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg`Max turns per round: ${{ count: orchestration.maxTurnsPerRound }}`)}
              </Text>
            </>
          )}
        </View>
      )}
      {props.overview === null ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {m(msg("Loading context…"))}
        </Text>
      ) : (
        <>
          <View layout={{ gap: 4 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {m(msg("Rolling summary"))}
            </Text>
            {visible.covered === null ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg("No summary yet. One is assembled as the room accumulates messages."))}
              </Text>
            ) : (
              <>
                <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                  {m(msg`Covered through message ${{ count: visible.covered }}`)}
                </Text>
                {SECTION_ORDER.map((section) => (
                  <View key={section} layout={{ gap: 2 }}>
                    <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                      {sectionTitle(section, m)}
                    </Text>
                    {visible.units[section].length === 0 ? (
                      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                        {m(msg("None."))}
                      </Text>
                    ) : (
                      visible.units[section].map((unit) => (
                        <View key={unit.id} layout={{ gap: 2, paddingLeft: 4 }}>
                          {reachable(unit) ? (
                            <Pressable
                              onPress={() => openSource(unit)}
                              layout={{ alignSelf: "flex-start" }}
                            >
                              <Text fontSize={12} color={theme.primary} numberOfLines={0}>
                                {unit.label}
                              </Text>
                            </Pressable>
                          ) : (
                            <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                              {unit.label}
                            </Text>
                          )}
                          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                            {unit.body}
                          </Text>
                        </View>
                      ))
                    )}
                  </View>
                ))}
              </>
            )}
          </View>
          <View layout={{ gap: 4 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {m(msg("Pinned notes"))}
            </Text>
            {pins.length === 0 ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg("No pinned notes yet."))}
              </Text>
            ) : (
              pins.map((pin) => (
                <View key={pin.pinId} layout={{ gap: 2 }}>
                  <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                    {pin.text}
                  </Text>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                      {m(msg`Pinned by ${{ author: pin.author.name }}`)}
                    </Text>
                    {props.canEdit === true && props.onRemovePin !== undefined ? (
                      <Pressable
                        onPress={() => props.onRemovePin?.(pin.pinId)}
                        layout={{ paddingTop: 2, paddingBottom: 2 }}
                      >
                        <Text fontSize={12} fontWeight="medium" color={theme.danger}>
                          {m(msg("Remove"))}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))
            )}
          </View>
          <View layout={{ gap: 4 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {m(msg("Unfinished work"))}
            </Text>
            {groups.length === 0 ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg("Everyone is caught up."))}
              </Text>
            ) : (
              groups.map((group) => (
                <View key={group.memberId} layout={{ gap: 2 }}>
                  <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                    {group.name}
                  </Text>
                  {group.items.map((item) => (
                    <Text
                      key={`${item.kind}:${item.workId}`}
                      fontSize={12}
                      color={theme.muted}
                      numberOfLines={0}
                    >
                      {`${workKind(item.kind, m)}: ${item.summary}`}
                    </Text>
                  ))}
                </View>
              ))
            )}
          </View>
        </>
      )}
    </View>
  );
}

function sectionTitle(section: SummarySection, m: ReturnType<typeof useMessages>): string {
  switch (section) {
    case "goal":
      return m(msg("Goal and status"));
    case "conclusions":
      return m(msg("Settled conclusions"));
    case "questions":
      return m(msg("Open questions"));
    case "members":
      return m(msg("Members at work"));
    case "excerpt":
      return m(msg("Source excerpts"));
  }
}

function workKind(
  kind: "owe_answer" | "await_answer" | "received_handoff",
  m: ReturnType<typeof useMessages>,
): string {
  if (kind === "owe_answer") return m(msg("Owes an answer"));
  if (kind === "await_answer") return m(msg("Waiting for an answer"));
  return m(msg("Received a handoff"));
}
