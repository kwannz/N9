// 职责：房间上下文面板的「文件夹」节：列出主文件夹与更多文件夹，按权限添加或移除。
// 边界：只调用 rooms.addFolder / rooms.removeFolder；项目名称来自外壳快照，服务端负责校验与拒绝。
// 不变量：主文件夹始终在首位且不可移除；已删除项目显示为不可用；写操作经 permissionAtom 门控，失败原样显示。
import type { EnvironmentId, ProjectId, Room } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { FolderIcon, HomeIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { addableRoomFolders, roomFolderRows } from "./roomContext.logic";

export function RoomFoldersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly room: Pick<Room, "id" | "projectId" | "folders">;
}) {
  const gt = useGT();
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const canAdd = useAtomValue(roomEnvironment.addFolder.permissionAtom(props.environmentId));
  const canRemove = useAtomValue(roomEnvironment.removeFolder.permissionAtom(props.environmentId));
  const addFolder = useAtomCommand(roomEnvironment.addFolder, { reportFailure: false });
  const removeFolder = useAtomCommand(roomEnvironment.removeFolder, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projects = snapshot?.projects ?? [];
  const rows = roomFolderRows(props.room, projects);
  const addable = addableRoomFolders(props.room, projects);

  const run = async (
    command: typeof addFolder | typeof removeFolder,
    projectId: ProjectId,
  ): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await command({
      environmentId: props.environmentId,
      input: { roomId: props.room.id, projectId },
    });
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
      <ul className="flex flex-col gap-1">
        {rows.map((row) => (
          <li key={row.projectId} className="flex min-w-0 items-center gap-1.5 text-xs">
            {row.home ? (
              <HomeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            ) : (
              <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span
              className={
                row.title === null
                  ? "min-w-0 flex-1 truncate text-muted-foreground italic"
                  : "min-w-0 flex-1 truncate"
              }
            >
              {row.title ?? m(msg("Unavailable folder"))}
            </span>
            {row.home ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                <T>Home</T>
              </span>
            ) : (
              <button
                type="button"
                className="shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                aria-label={`${m(msg("Remove folder"))}: ${row.title ?? row.projectId}`}
                disabled={!canRemove || busy}
                onClick={() => void run(removeFolder, row.projectId)}
              >
                <Trash2Icon className="size-3" aria-hidden />
              </button>
            )}
          </li>
        ))}
      </ul>
      {addable.length === 0 ? null : (
        <Select
          value={null}
          disabled={!canAdd || busy}
          onValueChange={(value) => {
            if (typeof value === "string") void run(addFolder, value as ProjectId);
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
