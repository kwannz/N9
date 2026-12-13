// 职责：移动端的房间页面：选环境与房间，只读展示合流时间线，并以人类身份发言。
// 边界：第一版不做成员管理、建群或审批；这些留在网页端。只调用 rooms.list / rooms.timeline / rooms.postMessage。
// 不变量：时间线经 mergeRoomTimeline 去重排序；发送成功后重读时间线；移除的成员不会出现在任何列表。
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t4tools/client-runtime/errors";
import type { EnvironmentId, RoomId, RoomSummary } from "@t4tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { RoomContextReadOnly } from "./RoomContextReadOnly";
import { roomContextEnvironment, roomEnvironment } from "./roomAtoms";
import { mergeRoomTimeline } from "./roomTimeline.logic";

const ROOM_REFRESH_INTERVAL_MS = 4_000;

export function RoomsRouteScreen() {
  const { environments, isReady } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const [askedEnvironmentId, setAskedEnvironmentId] = useState<EnvironmentId | null>(null);
  const active =
    connected.find((environment) => environment.environmentId === askedEnvironmentId) ??
    connected[0] ??
    null;

  if (!isReady) return null;
  if (active === null) {
    return (
      <ScreenScrollView contentInsetAdjustmentBehavior="automatic">
        <Text className="px-5 py-6 text-sm text-foreground-muted">
          {m(msg("Connect an environment to use rooms."))}
        </Text>
      </ScreenScrollView>
    );
  }
  return (
    <RoomBrowser
      key={active.environmentId}
      environmentId={active.environmentId}
      environments={connected.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
      }))}
      onPickEnvironment={setAskedEnvironmentId}
      bottomInset={insets.bottom}
    />
  );
}

function RoomBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly onPickEnvironment: (environmentId: EnvironmentId) => void;
  readonly bottomInset: number;
}) {
  const m = useMessages();
  const [roomId, setRoomId] = useState<RoomId | null>(null);
  const listAtom = roomEnvironment.list({ environmentId: props.environmentId, input: {} });
  const listResult = useAtomValue(listAtom);
  const rooms = AsyncResult.getOrElse(listResult, () => null)?.rooms ?? [];
  const selected =
    roomId === null ? null : (rooms.find((summary) => summary.room.id === roomId) ?? null);
  const refreshList = useAtomRefresh(listAtom);

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- keeps the room list in step with rooms created on the web while the screen is open
  useEffect(() => {
    const timer = setInterval(refreshList, ROOM_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshList]);

  if (selected !== null) {
    return (
      <RoomTimelineScreen
        environmentId={props.environmentId}
        summary={selected}
        onBack={() => setRoomId(null)}
        bottomInset={props.bottomInset}
      />
    );
  }

  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: props.bottomInset + 24 }}
    >
      {props.environments.length > 1 ? (
        <View className="flex-row flex-wrap gap-2 px-5 py-3">
          {props.environments.map((environment) => {
            const selectedEnvironment = environment.environmentId === props.environmentId;
            return (
              <Pressable
                key={environment.environmentId}
                onPress={() => props.onPickEnvironment(environment.environmentId)}
                className={cn(
                  "rounded-full px-3 py-1.5",
                  selectedEnvironment ? "bg-primary" : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "font-t4-medium text-xs",
                    selectedEnvironment ? "text-primary-foreground" : "text-foreground-secondary",
                  )}
                >
                  {environment.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {rooms.length === 0 ? (
        <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
          {listResult.waiting ? m(msg("Loading rooms…")) : m(msg("No rooms yet."))}
        </Text>
      ) : (
        rooms.map((summary) => (
          <RoomRow
            key={summary.room.id}
            summary={summary}
            onPress={() => setRoomId(summary.room.id)}
          />
        ))
      )}
    </ScreenScrollView>
  );
}

function RoomRow(props: { readonly summary: RoomSummary; readonly onPress: () => void }) {
  const m = useMessages();
  const status = props.summary.state.paused ? m(msg("Stopped")) : m(msg("Active"));
  const policy =
    props.summary.room.replyPolicy === "mentions"
      ? m(msg("Only @-mentioned bots reply"))
      : m(msg("Every bot member replies"));
  return (
    <Pressable
      onPress={props.onPress}
      className="gap-1 border-b border-border-subtle px-5 py-3 active:bg-subtle"
    >
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-base font-t4-medium text-foreground" numberOfLines={1}>
          {props.summary.room.name}
        </Text>
        <Text className="text-xs text-foreground-muted">{status}</Text>
      </View>
      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
        {`${props.summary.members.length} ${m(msg("members"))} · ${policy}`}
      </Text>
    </Pressable>
  );
}

function RoomTimelineScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly summary: RoomSummary;
  readonly onBack: () => void;
  readonly bottomInset: number;
}) {
  const m = useMessages();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timelineAtom = roomEnvironment.timeline({
    environmentId: props.environmentId,
    input: { roomId: props.summary.room.id },
  });
  const timelineResult = useAtomValue(timelineAtom);
  const timeline = AsyncResult.getOrElse(timelineResult, () => null);
  const contextAtom = roomContextEnvironment.context({
    environmentId: props.environmentId,
    input: { roomId: props.summary.room.id },
  });
  const contextResult = useAtomValue(contextAtom);
  const context = AsyncResult.getOrElse(contextResult, () => null);
  const members = timeline?.members ?? props.summary.members;
  const items = mergeRoomTimeline({ members, items: timeline?.items ?? [] });
  const state = timeline?.state ?? props.summary.state;
  const room = timeline?.room ?? props.summary.room;
  const refreshTimeline = useAtomRefresh(timelineAtom);
  const refreshContext = useAtomRefresh(contextAtom);
  const postMessage = useAtomCommand(roomEnvironment.postMessage, { reportFailure: false });

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- keeps the open room and its context in step with member threads while the screen is mounted
  useEffect(() => {
    const timer = setInterval(() => {
      refreshTimeline();
      refreshContext();
    }, ROOM_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshContext, refreshTimeline]);

  const send = async () => {
    const text = draft.trim();
    if (text.length === 0 || sending) return;
    setSending(true);
    setError(null);
    const result = await postMessage({
      environmentId: props.environmentId,
      input: { roomId: props.summary.room.id, text },
    });
    setSending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("The room request failed.")),
      );
      return;
    }
    setDraft("");
    refreshTimeline();
  };

  const status = state.paused ? m(msg("Stopped")) : m(msg("Active"));
  const meta = `${status} · ${members.length} ${m(msg("members"))} · ${m(msg("Handoffs"))} ${state.handoffCount}/${state.handoffLimit}`;
  const canSend = !sending && draft.trim().length > 0;

  return (
    <View className="flex-1">
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-3 px-4 py-4"
      >
        <Pressable onPress={props.onBack} className="self-start">
          <Text className="text-sm text-primary">{m(msg("All rooms"))}</Text>
        </Pressable>
        <View className="gap-1">
          <Text className="text-xl font-t4-semibold text-foreground">{room.name}</Text>
          <Text className="text-xs text-foreground-muted">{meta}</Text>
          <Text className="text-xs text-foreground-secondary">
            {members.map((member) => member.name).join(", ")}
          </Text>
        </View>
        <RoomContextReadOnly overview={context} members={members} />
        {items.length === 0 ? (
          <Text className="py-6 text-center text-sm text-foreground-muted">
            {m(msg("No messages yet. Type @ to wake a member."))}
          </Text>
        ) : (
          items.map((item) => {
            if (item.type === "notice") {
              return (
                <Text
                  key={`notice:${item.kind}`}
                  className="self-center text-xs text-foreground-muted"
                >
                  {item.kind === "handoff_limit"
                    ? m(msg`Handed off ${{ count: item.handoffCount }} times. Reply to continue.`)
                    : m(msg("The room is stopped. Reply to continue."))}
                </Text>
              );
            }
            if (item.type === "proposal") {
              return (
                <View
                  key={`proposal:${item.delivery.deliveryId}`}
                  className="gap-1 rounded-2xl border border-warning-border bg-warning p-3"
                >
                  <Text className="font-t4-medium text-xs text-warning-foreground">
                    {m(msg("Pending proposal"))}
                  </Text>
                  <Text className="text-sm text-foreground" selectable>
                    {item.delivery.text}
                  </Text>
                  <Text className="text-xs text-warning-foreground">
                    {m(msg("Approve it from T4 on the web."))}
                  </Text>
                </View>
              );
            }
            return (
              <View key={`message:${item.messageId}`} className="gap-0.5">
                <Text className="font-t4-medium text-xs text-foreground-muted" numberOfLines={1}>
                  {item.author.kind === "bot" ? `@${item.author.name}` : item.author.name}
                </Text>
                <Text className="text-sm text-foreground" selectable>
                  {item.text}
                </Text>
              </View>
            );
          })
        )}
        {error === null ? null : <Text className="text-sm text-danger-foreground">{error}</Text>}
      </ScreenScrollView>
      <View
        className="gap-2 border-t border-border-subtle bg-screen px-4 pt-3"
        style={{ paddingBottom: props.bottomInset + 12 }}
      >
        <TextInput
          className="min-h-20"
          value={draft}
          onChangeText={setDraft}
          placeholder={m(msg("Message the room. @ a member to wake it."))}
          multiline
        />
        <Pressable
          onPress={() => void send()}
          disabled={!canSend}
          className={cn(
            "self-end rounded-full bg-primary px-4 py-2",
            canSend ? "active:opacity-80" : "opacity-50",
          )}
        >
          <Text className="font-t4-medium text-sm text-primary-foreground">{m(msg("Send"))}</Text>
        </Pressable>
      </View>
    </View>
  );
}
