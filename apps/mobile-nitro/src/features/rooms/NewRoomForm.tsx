/**
 * 职责：Nitro 端「新建群聊」表单：名称、主文件夹、要加入的 Bot，不需要先有线程。
 * 边界：先 rooms.create（不带 hostThreadId，由服务端建主线程），再逐个 rooms.addMember；不在本地拼房间。
 * 核心不变量：房间建成后即使有 Bot 加入失败也打开它，并把失败的 Bot 名列出来。
 */
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  type BotId,
  type EnvironmentId,
  type ProjectId,
  type RoomId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentSnapshotAtom } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { roomEnvironment } from "./roomAtoms.ts";

export function NewRoomForm(props: {
  readonly environmentId: EnvironmentId;
  readonly onCancel: () => void;
  /** The room exists; `failedBots` names bots that could not join. */
  readonly onCreated: (roomId: RoomId, failedBots: ReadonlyArray<string>) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const projects = (snapshot?.projects ?? []).filter(
    (project) => (project.archivedAt ?? null) === null,
  );
  const bots =
    AsyncResult.getOrElse(
      useAtomValue(roomEnvironment.bots({ environmentId: props.environmentId, input: {} })),
      () => null,
    )?.bots ?? [];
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
    const created = await runAtomCommand(appAtomRegistry, roomEnvironment.create, {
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
      const joined = await runAtomCommand(appAtomRegistry, roomEnvironment.addMember, {
        environmentId: props.environmentId,
        input: { roomId, botId: bot.id },
      });
      if (joined._tag !== "Success") failedBots.push(bot.name);
    }
    setBusy(false);
    props.onCreated(roomId, failedBots);
  };

  return (
    <View
      layout={{ gap: 12, padding: 12, marginLeft: 20, marginRight: 20, marginBottom: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
        {m(msg("New room"))}
      </Text>
      <TextInput
        placeholder={m(msg("Name"))}
        onTextChanged={(change) => setName(change.text)}
        layout={{ minHeight: 40 }}
      />
      <View layout={{ gap: 4 }}>
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("Home folder"))}
        </Text>
        <View layout={{ flexDirection: "row" }}>
          <FilterMenuChip
            label={home?.title ?? m(msg("No projects yet"))}
            accessibilityTitle={m(msg("Home folder"))}
            items={projects.map((project) => ({
              id: project.id,
              title: project.title,
              group: "home-folder",
              on: project.id === home?.id,
            }))}
            onSelect={(id) => {
              const project = projects.find((entry) => entry.id === id);
              if (project !== undefined) setPickedProjectId(project.id);
            }}
          />
        </View>
      </View>
      {bots.length === 0 ? null : (
        <View layout={{ gap: 4 }}>
          <Text fontSize={12} color={theme.secondary}>
            {m(msg("Bots"))}
          </Text>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {bots.map((bot) => {
              const on = botIds.has(bot.id);
              return (
                <Pressable
                  key={bot.id}
                  onPress={() => toggleBot(bot.id)}
                  layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
                  style={{ background: on ? theme.primary : theme.subtle, cornerRadius: 14 }}
                >
                  <Text
                    fontSize={13}
                    fontWeight="medium"
                    color={on ? theme.primaryForeground : theme.secondary}
                  >
                    {`@${bot.name}`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}
      {error === null ? null : (
        <Text fontSize={12} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
      <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Button compact label={m(msg("Cancel"))} onPress={props.onCancel} disabled={busy} />
        <Button
          compact
          tone="primary"
          label={m(msg("Create"))}
          onPress={() => void submit()}
          disabled={!canCreate}
        />
      </View>
    </View>
  );
}
