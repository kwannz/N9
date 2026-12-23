/**
 * 职责：手机端房间的「项目」一节：绑定房间显示单个项目与访问权限；legacy 房间只读并显示绑定提示。
 * 边界：只调用 rooms.setFolderAccess；不提供添加或移除目录，服务端强制单项目绑定。
 * 核心不变量：每个房间属于一个项目；legacy 房间保留历史只读，绑定入口在 Web/Desktop 完成。
 */
import { useAtomValue } from "@effect/atom-react";
import { roomProjectBinding } from "@n9tools/contracts";
import type { EnvironmentId, ProjectId, Room } from "@n9tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { roomEnvironment } from "./roomAtoms";
import { roomFolderRows } from "./roomContext.logic";

export function RoomFolders(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Room;
  /** Reports a failed command; success needs nothing, the room refreshes itself. */
  readonly onResult: (result: AsyncResult.AsyncResult<unknown, unknown>) => void;
}) {
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const projects = snapshot?.projects ?? [];
  const bound = roomProjectBinding(props.room) === "project";
  // An archived room refuses access changes until it is restored.
  const open = props.room.archivedAt === null;
  const canChangeAccess =
    useAtomValue(roomEnvironment.setFolderAccess.permissionAtom(props.environmentId)) && open;
  const setFolderAccess = useAtomCommand(roomEnvironment.setFolderAccess, {
    reportFailure: false,
  });
  const rows = roomFolderRows(props.room, projects);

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
      <Text className="font-n9-medium text-sm text-foreground">{m(msg("Project"))}</Text>
      {bound ? (
        rows.length === 0 ? (
          <Text className="text-xs text-foreground-muted">
            {m(msg("The bound project is unavailable."))}
          </Text>
        ) : (
          rows.map((row) => {
            const title = row.title ?? m(msg("Unavailable project"));
            const archived =
              projects.find((project) => project.id === row.projectId)?.archivedAt != null;
            return (
              <View key={row.projectId} className="flex-row items-center gap-2">
                <Text
                  className="min-w-0 flex-1 text-xs text-foreground-secondary"
                  numberOfLines={1}
                >
                  {title}
                </Text>
                {archived ? (
                  <Text className="rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs text-warning-foreground">
                    {m(msg("Archived"))}
                  </Text>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={m(msg("Project access"))}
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
              </View>
            );
          })
        )
      ) : (
        <>
          <Text className="text-xs text-foreground-muted">
            {m(
              msg(
                "This is a legacy room from the multi-folder era. Its history stays readable; bind it to one project in the desktop app to start new work.",
              ),
            )}
          </Text>
          {rows.length === 0 ? (
            <Text className="text-xs text-foreground-muted">
              {m(msg("No folders mounted on this legacy room."))}
            </Text>
          ) : (
            rows.map((row) => (
              <View key={row.projectId} className="flex-row items-center gap-2">
                <Text
                  className="min-w-0 flex-1 text-xs text-foreground-secondary"
                  numberOfLines={1}
                >
                  {row.title ?? m(msg("Unavailable project"))}
                </Text>
                <Text className="text-xs text-foreground-muted">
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
