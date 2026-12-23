// 职责：房间上下文面板的「文件夹」节：列出已挂载目录及其 read-only / read-write 权限，支持添加、移除与切换权限。
// 边界：只调用 rooms.addFolder / rooms.removeFolder / rooms.setFolderAccess；项目名称来自外壳快照，服务端负责校验与拒绝。
// 不变量：非宿主绑定的 home 目录与所有非 home 目录都可移除（包括最后一个目录回到 0 目录）；写操作经 permissionAtom 与 canEdit 门控，失败原样显示。
import type { AsyncResult } from "effect/reactivity";
import type { EnvironmentId, ProjectId, Room } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { FolderIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { roomHomeFolderLocked } from "@n9tools/client-runtime/state/rooms";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { addableRoomFolders, roomFolderRows } from "./roomContext.logic";

export function RoomFoldersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Pick<Room, "id" | "projectId" | "folders" | "mountedFolders" | "isZeroFolder"> & {
    readonly hostThreadId?: Room["hostThreadId"] | null;
    readonly hasHostThread?: Room["hasHostThread"];
  };
  readonly canEdit?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canEdit = props.canEdit !== false;
  const canAdd = useAtomValue(roomEnvironment.addFolder.permissionAtom(props.environmentId));
  const canRemove = useAtomValue(roomEnvironment.removeFolder.permissionAtom(props.environmentId));
  const canChangeAccess = useAtomValue(
    roomEnvironment.setFolderAccess.permissionAtom(props.environmentId),
  );
  const addFolder = useAtomCommand(roomEnvironment.addFolder, { reportFailure: false });
  const removeFolder = useAtomCommand(roomEnvironment.removeFolder, { reportFailure: false });
  const setFolderAccess = useAtomCommand(roomEnvironment.setFolderAccess, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const projects = snapshot?.projects ?? [];
  const rows = roomFolderRows(props.room, projects);
  const addable = addableRoomFolders(props.room, projects);

  const run = async <A, E>(
    operation: () => Promise<AsyncResult.AsyncResult<A, E>>,
  ): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await operation();
    setBusy(false);
    setError(roomCommandFailure(result));
  };

  return (
    <section
      aria-label={gt`Folders`}
      className="flex flex-col gap-2 border-b border-border/60 px-4 py-3"
    >
      <h3 className="font-medium text-sm">
        <T>Folders</T>
      </h3>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No folders mounted. This is a chat-only room.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map((row) => {
            const title = row.title ?? m(msg("Unavailable folder"));
            const homeLocked = roomHomeFolderLocked(props.room, row.projectId);
            const removeButton = (
              <button
                type="button"
                className="shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                aria-label={`${m(msg("Remove folder"))}: ${title}`}
                disabled={!canEdit || !canRemove || busy || homeLocked}
                onClick={() =>
                  void run(() =>
                    removeFolder({
                      environmentId: props.environmentId,
                      input: { roomId: props.room.id, projectId: row.projectId },
                    }),
                  )
                }
              >
                <Trash2Icon className="size-3" aria-hidden />
              </button>
            );
            return (
              <li key={row.projectId} className="flex min-w-0 items-center gap-1.5 text-xs">
                <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span
                  className={
                    row.title === null
                      ? "min-w-0 flex-1 truncate text-muted-foreground italic"
                      : "min-w-0 flex-1 truncate"
                  }
                >
                  {title}
                </span>
                <Select
                  value={row.access}
                  disabled={!canEdit || !canChangeAccess || busy}
                  onValueChange={(value) => {
                    if (value === "read-only" || value === "read-write") {
                      const next = value;
                      void run(() =>
                        setFolderAccess({
                          environmentId: props.environmentId,
                          input: {
                            roomId: props.room.id,
                            projectId: row.projectId,
                            access: next,
                          },
                        }),
                      );
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-auto shrink-0"
                    aria-label={`${m(msg("Folder access"))}: ${title}`}
                  >
                    <SelectValue>
                      {row.access === "read-only" ? <T>Read-only</T> : <T>Read-write</T>}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="read-only">
                      <T>Read-only</T>
                    </SelectItem>
                    <SelectItem value="read-write">
                      <T>Read-write</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
                {homeLocked ? (
                  <SharedTooltipTrigger
                    label={m(msg("A room's home folder cannot be removed."))}
                    render={<span className="inline-flex shrink-0">{removeButton}</span>}
                  />
                ) : (
                  removeButton
                )}
              </li>
            );
          })}
        </ul>
      )}
      {addable.length === 0 || !canEdit ? null : (
        <Select
          value={null}
          disabled={!canAdd || busy}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            void run(() =>
              addFolder({
                environmentId: props.environmentId,
                input: { roomId: props.room.id, projectId: value as ProjectId },
              }),
            );
          }}
        >
          <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt`Add folder`}>
            <SelectValue>
              <T>Add folder</T>
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {addable.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
