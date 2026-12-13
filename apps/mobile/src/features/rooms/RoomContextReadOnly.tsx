// 职责：手机端房间上下文只读视图：摘要四节、置顶记事与每个成员的未完成事项。
// 边界：只渲染 rooms.context 读模型；不提供任何编辑入口，写操作留在网页端。
// 不变量：没有摘要时显示空状态；被移除成员不出现；四节顺序固定。
import type { RoomContextOverview, RoomMember } from "@t4tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { groupWorkLedger, parseRoomSummary, type SummarySection } from "./roomContext.logic";

const SECTION_ORDER: ReadonlyArray<SummarySection> = [
  "goal",
  "conclusions",
  "questions",
  "members",
];

export function RoomContextReadOnly(props: {
  readonly overview: RoomContextOverview | null;
  readonly members: ReadonlyArray<RoomMember>;
}) {
  const m = useMessages();
  const parsed = parseRoomSummary(props.overview?.summary?.text ?? "");
  const groups = groupWorkLedger(props.overview?.ledger ?? { items: [] }, props.members);
  const pins = props.overview?.pins.pins ?? [];

  return (
    <View className="gap-2 rounded-2xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-t4-medium text-sm text-foreground">{m(msg("Room context"))}</Text>
      {props.overview === null ? (
        <Text className="text-xs text-foreground-muted">{m(msg("Loading context…"))}</Text>
      ) : (
        <>
          <View className="gap-1">
            <Text className="font-t4-medium text-xs text-foreground">
              {m(msg("Rolling summary"))}
            </Text>
            {parsed.covered === null ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg("No summary yet. One is assembled as the room accumulates messages."))}
              </Text>
            ) : (
              <>
                <Text className="text-xs text-foreground-muted">
                  {m(msg`Covered through message ${{ count: parsed.covered }}`)}
                </Text>
                {SECTION_ORDER.map((section) => (
                  <View key={section} className="gap-0.5">
                    <Text className="text-xs text-foreground-secondary">
                      {sectionTitle(section, m)}
                    </Text>
                    {parsed.units[section].length === 0 ? (
                      <Text className="text-xs text-foreground-muted">{m(msg("None."))}</Text>
                    ) : (
                      parsed.units[section].map((unit) => (
                        <View key={unit.id} className="gap-0.5 ps-1">
                          <Text className="text-xs text-foreground-secondary">{unit.label}</Text>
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
            <Text className="font-t4-medium text-xs text-foreground">{m(msg("Pinned notes"))}</Text>
            {pins.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg("No pinned notes yet."))}
              </Text>
            ) : (
              pins.map((pin) => (
                <View key={pin.pinId} className="gap-0.5">
                  <Text className="text-xs text-foreground-secondary">{pin.text}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {m(msg`Pinned by ${{ author: pin.author.name }}`)}
                  </Text>
                </View>
              ))
            )}
          </View>
          <View className="gap-1">
            <Text className="font-t4-medium text-xs text-foreground">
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
