/**
 * 职责：手机端「新建群聊」表单：名称、主文件夹、要加入的 Bot，不需要先有线程。
 * 边界：先 rooms.create（不带 hostThreadId，由服务端建主线程），再逐个 rooms.addMember；不在本地拼房间。
 * 核心不变量：房间建成后即使有 Bot 加入失败也打开它，并把失败的 Bot 名列出来。
 */
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  type BotId,
  type EnvironmentId,
  type ProjectId,
  type RoomId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { roomEnvironment } from "./roomAtoms";

export function NewRoomForm(props: {
  readonly environmentId: EnvironmentId;
  readonly onCancel: () => void;
  /** The room exists; `failedBots` names bots that could not join. */
  readonly onCreated: (roomId: RoomId, failedBots: ReadonlyArray<string>) => void;
}) {
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const projects = (snapshot?.projects ?? []).filter(
    (project) => (project.archivedAt ?? null) === null,
  );
  const bots =
    AsyncResult.getOrElse(
      useAtomValue(roomEnvironment.bots({ environmentId: props.environmentId, input: {} })),
      () => null,
    )?.bots ?? [];
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const addMember = useAtomCommand(roomEnvironment.addMember, { reportFailure: false });
  const [name, setName] = useState("");
  const [pickedProjectId, setPickedProjectId] = useState<ProjectId | null>(null);
  const [botIds, setBotIds] = useState<ReadonlySet<BotId>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const home = projects.find((project) => project.id === pickedProjectId) ?? projects[0] ?? null;
  const canCreate = !busy && name.trim().length > 0 && home !== null;

  const toggleBot = (botId: BotId) =>
    setBotIds((current) => {
      const next = new Set(current);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      return next;
    });

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    const created = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        projectId: home.id,
        replyPolicy: "mentions",
        handoffLimit: ROOM_DEFAULT_HANDOFF_LIMIT,
      },
    });
    if (created._tag !== "Success") {
      setBusy(false);
      setError(
        (created._tag === "Failure" ? errorDisplayMessage(Cause.squash(created.cause), m) : null) ??
          m(msg("The room request failed.")),
      );
      return;
    }
    const roomId = created.value.room.id;
    const failedBots: Array<string> = [];
    for (const bot of bots.filter((entry) => botIds.has(entry.id))) {
      const joined = await addMember({
        environmentId: props.environmentId,
        input: { roomId, botId: bot.id },
      });
      if (joined._tag !== "Success") failedBots.push(bot.name);
    }
    setBusy(false);
    props.onCreated(roomId, failedBots);
  };

  return (
    <View className="mx-5 my-3 gap-3 rounded-2xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-t4-medium text-sm text-foreground">{m(msg("New room"))}</Text>
      <TextInput value={name} onChangeText={setName} placeholder={m(msg("Name"))} autoFocus />
      <View className="gap-1">
        <Text className="text-xs text-foreground-secondary">{m(msg("Home folder"))}</Text>
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={m(msg("Home folder"))}
          actions={projects.map((project) => ({
            id: project.id,
            title: project.title,
            state: project.id === home?.id ? "on" : "off",
          }))}
          onPressAction={({ nativeEvent }) => {
            const project = projects.find((entry) => entry.id === nativeEvent.event);
            if (project !== undefined) setPickedProjectId(project.id);
          }}
        >
          <View className="self-start rounded-full bg-subtle px-3 py-1.5">
            <Text className="font-t4-medium text-xs text-foreground">
              {home?.title ?? m(msg("No projects yet"))}
            </Text>
          </View>
        </Menu>
      </View>
      {bots.length === 0 ? null : (
        <View className="gap-1">
          <Text className="text-xs text-foreground-secondary">{m(msg("Bots"))}</Text>
          <View className="flex-row flex-wrap gap-1.5">
            {bots.map((bot) => {
              const on = botIds.has(bot.id);
              return (
                <Pressable
                  key={bot.id}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  onPress={() => toggleBot(bot.id)}
                  className={cn("rounded-full px-3 py-1.5", on ? "bg-primary" : "bg-subtle")}
                >
                  <Text
                    className={cn(
                      "font-t4-medium text-xs",
                      on ? "text-primary-foreground" : "text-foreground-secondary",
                    )}
                  >
                    {`@${bot.name}`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}
      {error === null ? null : <Text className="text-xs text-danger-foreground">{error}</Text>}
      <View className="flex-row items-center justify-end gap-3">
        <Pressable accessibilityRole="button" onPress={props.onCancel} disabled={busy}>
          <Text className="text-sm text-foreground-secondary">{m(msg("Cancel"))}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !canCreate }}
          disabled={!canCreate}
          onPress={() => void submit()}
          className={cn("rounded-full bg-primary px-4 py-2", canCreate ? "" : "opacity-50")}
        >
          <Text className="font-t4-medium text-sm text-primary-foreground">{m(msg("Create"))}</Text>
        </Pressable>
      </View>
    </View>
  );
}
