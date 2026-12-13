// 职责：Nitro 客户端的房间视图：选环境与房间，只读展示合流时间线，并以人类身份发言。
// 边界：第一版不做成员管理、建群或审批；这些留在网页端。只调用 rooms.list / rooms.timeline / rooms.postMessage。
// 不变量：时间线经 mergeRoomTimeline 去重排序；发送成功后重读时间线；移除的成员不会出现在任何列表。
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t4tools/client-runtime/errors";
import { runAtomCommand } from "@t4tools/client-runtime/state/runtime";
import type { EnvironmentId, RoomId, RoomSummary } from "@t4tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { RoomContextReadOnly } from "./RoomContextReadOnly.tsx";
import { roomContextEnvironment, roomEnvironment } from "./roomAtoms.ts";
import { mergeRoomTimeline } from "./roomTimeline.logic.ts";

const ROOM_REFRESH_INTERVAL_MS = 4_000;

interface RoomsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** The room list across this device's connected environments; picking one opens its timeline. */
export function RoomsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const connected: ReadonlyArray<RoomsEnvironment> = presentations
    .filter(
      (presentation) =>
        presentation.connection.phase === "connected" && presentation.serverConfig !== null,
    )
    .map((presentation) => ({
      environmentId: presentation.entry.target.environmentId,
      label: presentation.entry.target.label,
    }));
  const [askedEnvironmentId, setAskedEnvironmentId] = useState<EnvironmentId | null>(null);
  const active =
    connected.find((environment) => environment.environmentId === askedEnvironmentId) ??
    connected[0] ??
    null;

  if (active === null) {
    return (
      <ScrollPage gap={12} paddingHorizontal={20} paddingTop={24} background={theme.screen}>
        <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
          {m(msg("Connect an environment to use rooms."))}
        </Text>
      </ScrollPage>
    );
  }

  return (
    <RoomBrowser
      key={active.environmentId}
      environmentId={active.environmentId}
      environments={connected}
      onPickEnvironment={setAskedEnvironmentId}
    />
  );
}

function RoomBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<RoomsEnvironment>;
  readonly onPickEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [roomId, setRoomId] = useState<RoomId | null>(null);
  const listAtom = roomEnvironment.list({ environmentId: props.environmentId, input: {} });
  const listResult = useAtomValue(listAtom);
  const rooms = AsyncResult.getOrElse(listResult, () => null)?.rooms ?? [];
  const selected =
    roomId === null ? null : (rooms.find((summary) => summary.room.id === roomId) ?? null);
  const refreshList = useAtomRefresh(listAtom);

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
      />
    );
  }

  return (
    <ScrollPage gap={0} paddingTop={8} paddingBottom={24} background={theme.screen}>
      {props.environments.length > 1 ? (
        <View layout={{ flexDirection: "row", gap: 8, paddingHorizontal: 20, paddingBottom: 12 }}>
          {props.environments.map((environment) => (
            <Pressable
              key={environment.environmentId}
              onPress={() => props.onPickEnvironment(environment.environmentId)}
              layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
              style={{
                background:
                  environment.environmentId === props.environmentId ? theme.primary : theme.subtle,
                cornerRadius: 14,
              }}
            >
              <Text
                fontSize={13}
                fontWeight="medium"
                color={
                  environment.environmentId === props.environmentId
                    ? theme.primaryForeground
                    : theme.secondary
                }
              >
                {environment.label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {rooms.length === 0 ? (
        <Text
          fontSize={15}
          color={theme.secondary}
          numberOfLines={0}
          layout={{ paddingHorizontal: 20, paddingTop: 12 }}
        >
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
    </ScrollPage>
  );
}

function RoomRow(props: { readonly summary: RoomSummary; readonly onPress: () => void }) {
  const m = useMessages();
  const theme = useTheme();
  const status = props.summary.state.paused ? m(msg("Stopped")) : m(msg("Active"));
  const policy =
    props.summary.room.replyPolicy === "mentions"
      ? m(msg("Only @-mentioned bots reply"))
      : m(msg("Every bot member replies"));
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        gap: 2,
        paddingLeft: 20,
        paddingRight: 20,
        paddingTop: 12,
        paddingBottom: 12,
        marginBottom: 1,
      }}
      style={{ background: theme.groupedCard }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {props.summary.room.name}
        </Text>
        <Text fontSize={12} color={theme.muted}>
          {status}
        </Text>
      </View>
      <Text fontSize={12} color={theme.muted} numberOfLines={1}>
        {`${props.summary.members.length} ${m(msg("members"))} · ${policy}`}
      </Text>
    </Pressable>
  );
}

function RoomTimelineScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly summary: RoomSummary;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [draft, setDraft] = useState("");
  const [composerKey, setComposerKey] = useState(0);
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
    const result = await runAtomCommand(appAtomRegistry, roomEnvironment.postMessage, {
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
    setComposerKey((key) => key + 1);
    refreshTimeline();
  };

  const status = state.paused ? m(msg("Stopped")) : m(msg("Active"));
  const meta = `${status} · ${members.length} ${m(msg("members"))} · ${m(msg("Handoffs"))} ${state.handoffCount}/${state.handoffLimit}`;

  return (
    <ScrollPage
      gap={12}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={16}
      background={theme.screen}
    >
      <Pressable onPress={props.onBack} layout={{ alignSelf: "flex-start" }}>
        <Text fontSize={14} color={theme.primary}>
          {m(msg("All rooms"))}
        </Text>
      </Pressable>
      <View layout={{ gap: 4 }}>
        <Text fontSize={22} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          {room.name}
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {meta}
        </Text>
        <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
          {members.map((member) => member.name).join(", ")}
        </Text>
      </View>
      <RoomContextReadOnly overview={context} members={members} />
      {items.length === 0 ? (
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(msg("No messages yet. Type @ to wake a member."))}
        </Text>
      ) : (
        items.map((item) => {
          if (item.type === "notice") {
            return (
              <Text key={`notice:${item.kind}`} fontSize={13} color={theme.muted} numberOfLines={0}>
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
                layout={{ gap: 4, padding: 12 }}
                style={{ background: theme.warningBackground, cornerRadius: 14 }}
              >
                <Text fontSize={13} fontWeight="medium" color={theme.warningForeground}>
                  {m(msg("Pending proposal"))}
                </Text>
                <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                  {item.delivery.text}
                </Text>
                <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
                  {m(msg("Approve it from T4 on the web."))}
                </Text>
              </View>
            );
          }
          return (
            <View key={`message:${item.messageId}`} layout={{ gap: 2 }}>
              <Text fontSize={12} fontWeight="medium" color={theme.muted} numberOfLines={1}>
                {item.author.kind === "bot" ? `@${item.author.name}` : item.author.name}
              </Text>
              <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
                {item.text}
              </Text>
            </View>
          );
        })
      )}
      {error === null ? null : (
        <Text fontSize={13} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
      <View layout={{ gap: 8 }}>
        <TextInput
          key={composerKey}
          defaultValue=""
          placeholder={m(msg("Message the room. @ a member to wake it."))}
          multiline
          onTextChanged={(change) => setDraft(change.text)}
          layout={{ minHeight: 72 }}
        />
        <Button
          label={m(msg("Send"))}
          onPress={() => void send()}
          disabled={sending || draft.trim().length === 0}
          compact
        />
      </View>
    </ScrollPage>
  );
}
