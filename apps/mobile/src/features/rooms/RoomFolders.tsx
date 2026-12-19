/**
 * 职责：手机端房间的文件夹一节：列出已挂载目录及 read-only / read-write 权限，支持添加、移除与切换权限。
 * 边界：只调用 rooms.addFolder / rooms.removeFolder / rooms.setFolderAccess；可否改动以服务端为准。
 * 核心不变量：任意已挂载目录都可移除（包括最后一个目录回到 0 目录）；已删除项目显示为不可用。
 */
import { useAtomValue } from "@effect/atom-react";
import { roomHomeFolderLocked } from "@n9tools/client-runtime/state/rooms";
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
  const canChangeAccess =
    useAtomValue(roomEnvironment.setFolderAccess.permissionAtom(props.environmentId)) && open;
  const addFolder = useAtomCommand(roomEnvironment.addFolder, { reportFailure: false });
  const removeFolder = useAtomCommand(roomEnvironment.removeFolder, { reportFailure: false });
  const setFolderAccess = useAtomCommand(roomEnvironment.setFolderAccess, {
    reportFailure: false,
  });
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
  const changeAccess = async (projectId: ProjectId, access: "read-only" | "read-write") => {
    props.onResult(
      await setFolderAccess({
        environmentId: props.environmentId,
        input: { roomId: props.room.id, projectId, access },
      }),
    );
  };

  return (
    <View className="gap-1.5 rounded-2xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-n9-medium text-sm text-foreground">{m(msg("Folders"))}</Text>
      {rows.length === 0 ? (
        <Text className="text-xs text-foreground-muted">
          {m(msg("No folders mounted. This is a chat-only room."))}
        </Text>
      ) : (
        rows.map((row) => {
          const title = row.title ?? m(msg("Unavailable folder"));
          const homeLocked = roomHomeFolderLocked(props.room, row.projectId);
          return (
            <View key={row.projectId} className="flex-row items-center gap-2">
              <Text className="min-w-0 flex-1 text-xs text-foreground-secondary" numberOfLines={1}>
                {title}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={m(msg("Folder access"))}
                accessibilityState={{ disabled: !canChangeAccess }}
                disabled={!canChangeAccess}
                onPress={() =>
                  void changeAccess(
                    row.projectId,
                    row.access === "read-only" ? "read-write" : "read-only",
                  )
                }
                className="rounded-full bg-subtle px-2 py-0.5"
              >
                <Text className="font-n9-medium text-xs text-foreground-secondary">
                  {row.access === "read-only" ? m(msg("Read-only")) : m(msg("Read-write"))}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${m(msg("Remove folder"))}: ${title}`}
                accessibilityState={{ disabled: !canRemove || homeLocked }}
                disabled={!canRemove || homeLocked}
                onPress={() => void remove(row.projectId)}
              >
                <Text className="text-xs text-danger-foreground">×</Text>
              </Pressable>
            </View>
          );
        })
      )}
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
