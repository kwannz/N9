/**
 * 职责：Nitro 端房间的文件夹一节：列出主文件夹与其余文件夹，按权限添加或移除。
 * 边界：只调用 rooms.addFolder / rooms.removeFolder；可否移除（主文件夹、排队中的工作）以服务端为准。
 * 核心不变量：主文件夹总在第一位且不可移除；已删除的项目显示为不可用而不是消失。
 */
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, Room } from "@n9tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentSnapshotAtom } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { roomEnvironment } from "./roomAtoms.ts";
import { addableRoomFolders, roomFolderRows } from "./roomContext.logic.ts";

export function RoomFolders(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Room;
  /** Reports a failed command; success needs nothing, the room refreshes itself. */
  readonly onResult: (result: AsyncResult.AsyncResult<unknown, unknown>) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const projects = snapshot?.projects ?? [];
  // An archived room refuses folder changes until it is restored.
  const open = props.room.archivedAt === null;
  const canAdd =
    useAtomValue(roomEnvironment.addFolder.permissionAtom(props.environmentId)) && open;
  const canRemove =
    useAtomValue(roomEnvironment.removeFolder.permissionAtom(props.environmentId)) && open;
  const rows = roomFolderRows(props.room, projects);
  const addable = addableRoomFolders(props.room, projects);

  const change = async (command: "add" | "remove", projectId: ProjectId) => {
    const input = {
      environmentId: props.environmentId,
      input: { roomId: props.room.id, projectId },
    };
    props.onResult(
      command === "add"
        ? await runAtomCommand(appAtomRegistry, roomEnvironment.addFolder, input)
        : await runAtomCommand(appAtomRegistry, roomEnvironment.removeFolder, input),
    );
  };

  return (
    <View
      layout={{ gap: 6, padding: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
        {m(msg("Folders"))}
      </Text>
      {rows.map((row) => (
        <View key={row.projectId} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
            {row.title ?? m(msg("Unavailable folder"))}
          </Text>
          {row.home ? (
            <Text fontSize={12} color={theme.muted}>
              {m(msg({ context: "the room's home folder" })`Home`)}
            </Text>
          ) : canRemove ? (
            <Pressable onPress={() => void change("remove", row.projectId)}>
              <Text fontSize={12} fontWeight="medium" color={theme.danger}>
                {m(msg("Remove folder"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      {canAdd && addable.length > 0 ? (
        <View layout={{ flexDirection: "row", paddingTop: 4 }}>
          <FilterMenuChip
            label={m(msg("Add folder"))}
            accessibilityTitle={m(msg("Add folder"))}
            selectionIcon="plus"
            items={addable.map((project) => ({
              id: project.id,
              title: project.title,
              group: "folders",
              on: false,
            }))}
            onSelect={(id) => {
              const project = addable.find((entry) => entry.id === id);
              if (project !== undefined) void change("add", project.id);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
