/**
 * 职责：手机端房间的文件夹一节：列出主文件夹与其余文件夹，按权限添加或移除。
 * 边界：只调用 rooms.addFolder / rooms.removeFolder；可否移除（主文件夹、排队中的工作）以服务端为准。
 * 核心不变量：主文件夹总在第一位且不可移除；已删除的项目显示为不可用而不是消失。
 */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, Room } from "@n9tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { roomEnvironment } from "./roomAtoms";
import { addableRoomFolders, roomFolderRows } from "./roomContext.logic";

export function RoomFolders(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Room;
  /** Reports a failed command; success needs nothing, the room refreshes itself. */
  readonly onResult: (result: AsyncResult.AsyncResult<unknown, unknown>) => void;
}) {
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const projects = snapshot?.projects ?? [];
  // An archived room refuses folder changes until it is restored.
  const open = props.room.archivedAt === null;
  const canAdd =
    useAtomValue(roomEnvironment.addFolder.permissionAtom(props.environmentId)) && open;
  const canRemove =
    useAtomValue(roomEnvironment.removeFolder.permissionAtom(props.environmentId)) && open;
  const addFolder = useAtomCommand(roomEnvironment.addFolder, { reportFailure: false });
  const removeFolder = useAtomCommand(roomEnvironment.removeFolder, { reportFailure: false });
  const rows = roomFolderRows(props.room, projects);
  const addable = addableRoomFolders(props.room, projects);

  const add = async (projectId: ProjectId) => {
    props.onResult(
      await addFolder({
        environmentId: props.environmentId,
        input: { roomId: props.room.id, projectId },
      }),
    );
  };
  const remove = async (projectId: ProjectId) => {
    props.onResult(
      await removeFolder({
        environmentId: props.environmentId,
        input: { roomId: props.room.id, projectId },
      }),
    );
  };

  return (
    <View className="gap-1.5 rounded-2xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-n9-medium text-sm text-foreground">{m(msg("Folders"))}</Text>
      {rows.map((row) => {
        const title = row.title ?? m(msg("Unavailable folder"));
        return (
          <View key={row.projectId} className="flex-row items-center gap-2">
            <Text className="min-w-0 flex-1 text-xs text-foreground-secondary" numberOfLines={1}>
              {title}
            </Text>
            {row.home ? (
              <Text className="text-xs text-foreground-muted">
                {m(msg({ context: "the room's home folder" })`Home`)}
              </Text>
            ) : canRemove ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={m(msg("Remove folder"))}
                onPress={() => void remove(row.projectId)}
                className="active:opacity-60"
              >
                <Text className="font-n9-medium text-xs text-danger-foreground">
                  {m(msg("Remove folder"))}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {canAdd && addable.length > 0 ? (
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={m(msg("Add folder"))}
          actions={addable.map((project) => ({ id: project.id, title: project.title }))}
          onPressAction={({ nativeEvent }) => {
            const project = addable.find((entry) => entry.id === nativeEvent.event);
            if (project !== undefined) void add(project.id);
          }}
        >
          <View className="self-start pt-1">
            <Text className="font-n9-medium text-xs text-primary">{m(msg("Add folder"))}</Text>
          </View>
        </Menu>
      ) : null}
    </View>
  );
}
