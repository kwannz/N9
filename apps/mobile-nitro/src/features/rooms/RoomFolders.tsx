/**
 * 职责：Nitro 端房间的文件夹一节：列出已挂载目录及 read-only / read-write 权限，支持添加、移除与切换权限。
 * 边界：只调用 rooms.addFolder / rooms.removeFolder / rooms.setFolderAccess；可否改动以服务端为准。
 * 核心不变量：任意已挂载目录都可移除（包括最后一个目录回到 0 目录）；已删除项目显示为不可用。
 */
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import { roomHomeFolderLocked } from "@n9tools/client-runtime/state/rooms";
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
  const canChangeAccess =
    useAtomValue(roomEnvironment.setFolderAccess.permissionAtom(props.environmentId)) && open;
  const rows = roomFolderRows(props.room, projects);
  const addable = addableRoomFolders(props.room, projects);

  const add = async (projectId: ProjectId) => {
    props.onResult(
      await runAtomCommand(appAtomRegistry, roomEnvironment.addFolder, {
        environmentId: props.environmentId,
        input: { roomId: props.room.id, projectId },
      }),
    );
  };
  const remove = async (projectId: ProjectId) => {
    props.onResult(
      await runAtomCommand(appAtomRegistry, roomEnvironment.removeFolder, {
        environmentId: props.environmentId,
        input: { roomId: props.room.id, projectId },
      }),
    );
  };
  const toggleAccess = async (projectId: ProjectId, access: "read-only" | "read-write") => {
    props.onResult(
      await runAtomCommand(appAtomRegistry, roomEnvironment.setFolderAccess, {
        environmentId: props.environmentId,
        input: { roomId: props.room.id, projectId, access },
      }),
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
      {rows.length === 0 ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {m(msg("No folders mounted. This is a chat-only room."))}
        </Text>
      ) : (
        rows.map((row) => {
          const title = row.title ?? m(msg("Unavailable folder"));
          const homeLocked = roomHomeFolderLocked(props.room, row.projectId);
          const accessLabel =
            row.access === "read-only" ? m(msg("Read-only")) : m(msg("Read-write"));
          return (
            <View
              key={row.projectId}
              layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
                {title}
              </Text>
              {canChangeAccess ? (
                <Pressable
                  onPress={() =>
                    void toggleAccess(
                      row.projectId,
                      row.access === "read-only" ? "read-write" : "read-only",
                    )
                  }
                >
                  <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                    {accessLabel}
                  </Text>
                </Pressable>
              ) : (
                <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                  {accessLabel}
                </Text>
              )}
              {canRemove && !homeLocked ? (
                <Pressable onPress={() => void remove(row.projectId)}>
                  <Text fontSize={12} color={theme.danger}>
                    {m(msg("Remove folder"))}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        })
      )}
      {canAdd && addable.length > 0 ? (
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
            if (project !== undefined) void add(project.id);
          }}
        />
      ) : null}
    </View>
  );
}
