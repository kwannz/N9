/**
 * 职责：Nitro 端房间的「项目」一节：绑定房间显示单个项目与访问权限；legacy 房间只读并显示绑定提示。
 * 边界：只调用 rooms.setFolderAccess；不提供添加或移除目录，服务端强制单项目绑定。
 * 核心不变量：每个房间属于一个项目；legacy 房间保留历史只读，绑定入口在 Web/Desktop 完成。
 */
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import { roomProjectBinding } from "@n9tools/contracts";
import type { EnvironmentId, ProjectId, Room } from "@n9tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentSnapshotAtom } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { roomEnvironment } from "./roomAtoms.ts";
import { roomFolderRows } from "./roomContext.logic.ts";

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
  const bound = roomProjectBinding(props.room) === "project";
  // An archived room refuses access changes until it is restored.
  const open = props.room.archivedAt === null;
  const canChangeAccess =
    useAtomValue(roomEnvironment.setFolderAccess.permissionAtom(props.environmentId)) && open;
  const rows = roomFolderRows(props.room, projects);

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
        {m(msg("Project"))}
      </Text>
      {bound ? (
        rows.length === 0 ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(msg("The bound project is unavailable."))}
          </Text>
        ) : (
          rows.map((row) => {
            const title = row.title ?? m(msg("Unavailable project"));
            const accessLabel =
              row.access === "read-only" ? m(msg("Read-only")) : m(msg("Read-write"));
            const archived =
              projects.find((project) => project.id === row.projectId)?.archivedAt != null;
            return (
              <View
                key={row.projectId}
                layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              >
                <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
                  {title}
                </Text>
                {archived ? (
                  <Text fontSize={11} color={theme.warning}>
                    {m(msg("Archived"))}
                  </Text>
                ) : null}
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
              </View>
            );
          })
        )
      ) : (
        <>
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(
              msg(
                "This is a legacy room from the multi-folder era. Its history stays readable; bind it to one project in the desktop app to start new work.",
              ),
            )}
          </Text>
          {rows.length === 0 ? (
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(msg("No folders mounted on this legacy room."))}
            </Text>
          ) : (
            rows.map((row) => (
              <View
                key={row.projectId}
                layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              >
                <Text fontSize={13} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
                  {row.title ?? m(msg("Unavailable project"))}
                </Text>
                <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                  {row.access === "read-only" ? m(msg("Read-only")) : m(msg("Read-write"))}
                </Text>
              </View>
            ))
          )}
        </>
      )}
    </View>
  );
}
