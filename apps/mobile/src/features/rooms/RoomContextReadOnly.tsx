/**
 * 职责：手机端房间上下文只读视图：摘要四节（出处可跳到成员线程）、置顶记事删除与未完成事项。
 * 边界：只渲染 rooms.context 读模型与传入的时间线；写入口只有受 canEdit 门控的删置顶。
 * 核心不变量：被移除成员的条目与失效指针不显示；无法解析出处的条目不给跳转；待删除的置顶先本地隐藏。
 */
import { roomOrchestration } from "@n9tools/client-runtime/state/rooms";
import type { Room, RoomContextOverview, RoomMember, RoomTimelineItem } from "@n9tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import {
  filterSummaryUnits,
  groupWorkLedger,
  parseRoomSummary,
  summaryTargetOpenable,
  summaryUnitTarget,
  type SummarySection,
  type SummaryUnit,
} from "./roomContext.logic";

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
  const reachable = (unit: SummaryUnit) => reachableTarget(unit) !== null;
  const openSource = (unit: SummaryUnit) => {
    const target = reachableTarget(unit);
    if (target !== null) props.onOpenThread(target.threadId);
  };

  return (
    <View className="gap-2 rounded-2xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-n9-medium text-sm text-foreground">{m(msg("Room context"))}</Text>
      {orchestration === null ? null : (
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{m(msg("Orchestration"))}</Text>
          {orchestration.mode === "router" ? (
            <>
              <Text className="text-xs text-foreground-muted">{m(msg("Router"))}</Text>
              <Text className="text-xs text-foreground-muted">
                {orchestration.replyPolicy === "mentions"
                  ? m(msg("Only @-mentioned bots"))
                  : m(msg("Every bot member"))}
              </Text>
            </>
          ) : (
            <>
              <Text className="text-xs text-foreground-muted">
                {`${m(msg("Group engine"))} · ${engineModeText(orchestration.engineMode, m)}`}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {orchestration.moderatorInstanceId === null
                  ? m(msg("No moderator"))
                  : m(
                      msg`Moderator: ${{ name: props.members.find((member) => member.instanceId === orchestration.moderatorInstanceId)?.name ?? orchestration.moderatorInstanceId }}`,
                    )}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {m(msg`Max turns per round: ${{ count: orchestration.maxTurnsPerRound }}`)}
              </Text>
            </>
          )}
        </View>
      )}
      {props.overview === null ? (
        <Text className="text-xs text-foreground-muted">{m(msg("Loading context…"))}</Text>
      ) : (
        <>
          <View className="gap-1">
            <Text className="font-n9-medium text-xs text-foreground">
              {m(msg("Rolling summary"))}
            </Text>
            {visible.covered === null ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg("No summary yet. One is assembled as the room accumulates messages."))}
              </Text>
            ) : (
              <>
                <Text className="text-xs text-foreground-muted">
                  {m(msg`Covered through message ${{ count: visible.covered }}`)}
                </Text>
                {SECTION_ORDER.map((section) => (
                  <View key={section} className="gap-0.5">
                    <Text className="text-xs text-foreground-secondary">
                      {sectionTitle(section, m)}
                    </Text>
                    {visible.units[section].length === 0 ? (
                      <Text className="text-xs text-foreground-muted">{m(msg("None."))}</Text>
                    ) : (
                      visible.units[section].map((unit) => (
                        <View key={unit.id} className="gap-0.5 ps-1">
                          {reachable(unit) ? (
                            <Pressable
                              accessibilityRole="link"
                              accessibilityLabel={m(msg("Open source message"))}
                              onPress={() => openSource(unit)}
                              className="self-start active:opacity-60"
                            >
                              <Text className="text-xs text-primary">{unit.label}</Text>
                            </Pressable>
                          ) : (
                            <Text className="text-xs text-foreground-secondary">{unit.label}</Text>
                          )}
                          <Text className="text-xs text-foreground-muted">{unit.body}</Text>
                        </View>
                      ))
                    )}
                  </View>
                ))}
              </>
            )}
          </View>
          <View className="gap-1">
            <Text className="font-n9-medium text-xs text-foreground">{m(msg("Pinned notes"))}</Text>
            {pins.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg("No pinned notes yet."))}
              </Text>
            ) : (
              pins.map((pin) => (
                <View key={pin.pinId} className="gap-0.5">
                  <Text className="text-xs text-foreground-secondary">{pin.text}</Text>
                  <View className="flex-row items-center gap-2">
                    <Text className="text-xs text-foreground-muted">
                      {m(msg`Pinned by ${{ author: pin.author.name }}`)}
                    </Text>
                    {props.canEdit === true && props.onRemovePin !== undefined ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={m(msg("Remove pin"))}
                        onPress={() => props.onRemovePin?.(pin.pinId)}
                        className="active:opacity-60"
                      >
                        <Text className="font-n9-medium text-xs text-danger-foreground">
                          {m(msg("Remove"))}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))
            )}
          </View>
          <View className="gap-1">
            <Text className="font-n9-medium text-xs text-foreground">
              {m(msg("Unfinished work"))}
            </Text>
            {groups.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg("Everyone is caught up."))}
              </Text>
            ) : (
              groups.map((group) => (
                <View key={group.memberId} className="gap-0.5">
                  <Text className="text-xs text-foreground-secondary">{group.name}</Text>
                  {group.items.map((item) => (
                    <Text
                      key={`${item.kind}:${item.workId}`}
                      className="text-xs text-foreground-muted"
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
