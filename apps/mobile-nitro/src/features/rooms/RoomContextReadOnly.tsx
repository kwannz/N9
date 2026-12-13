// 职责：Nitro 移动端房间上下文只读视图：摘要四节、置顶记事与每个成员的未完成事项。
// 边界：只渲染 rooms.context 读模型；不提供任何编辑入口，写操作留在网页端。
// 不变量：没有摘要时显示空状态；被移除成员不出现；四节顺序固定。
import type { RoomContextOverview, RoomMember } from "@t4tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { groupWorkLedger, parseRoomSummary, type SummarySection } from "./roomContext.logic.ts";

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
  const theme = useTheme();
  const parsed = parseRoomSummary(props.overview?.summary?.text ?? "");
  const groups = groupWorkLedger(props.overview?.ledger ?? { items: [] }, props.members);
  const pins = props.overview?.pins.pins ?? [];

  return (
    <View
      layout={{ gap: 8, padding: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
        {m(msg("Room context"))}
      </Text>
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
            {parsed.covered === null ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg("No summary yet. One is assembled as the room accumulates messages."))}
              </Text>
            ) : (
              <>
                <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                  {m(msg`Covered through message ${{ count: parsed.covered }}`)}
                </Text>
                {SECTION_ORDER.map((section) => (
                  <View key={section} layout={{ gap: 2 }}>
                    <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                      {sectionTitle(section, m)}
                    </Text>
                    {parsed.units[section].length === 0 ? (
                      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                        {m(msg("None."))}
                      </Text>
                    ) : (
                      parsed.units[section].map((unit) => (
                        <View key={unit.id} layout={{ gap: 1, paddingLeft: 8 }}>
                          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                            {unit.label}
                          </Text>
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
                <View key={pin.pinId} layout={{ gap: 1 }}>
                  <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                    {pin.text}
                  </Text>
                  <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                    {m(msg`Pinned by ${{ author: pin.author.name }}`)}
                  </Text>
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
                <View key={group.memberId} layout={{ gap: 1 }}>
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
