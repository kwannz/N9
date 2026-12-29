// 职责：成员目录授权子集编辑控件：选择全部挂载、无目录或指定目录子集及权限。
// 边界：只编辑 MemberFolderAccess 值，不直接发请求。
import {
  memberFolderAccessIncludesProject,
  type MemberFolderAccess,
  type ProjectId,
  type RoomFolderAccessMode,
} from "@n9tools/contracts";
import { T, useGT } from "gt-react";

import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  memberFolderAccessMode,
  setSubsetFolderAccess,
  startSubsetAccess,
  toggleSubsetFolder,
} from "./memberInstance.logic";

export interface MemberFolderMountOption {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly access: RoomFolderAccessMode;
}

export function MemberFolderAccessFields(props: {
  readonly mounts: ReadonlyArray<MemberFolderMountOption>;
  readonly value: MemberFolderAccess;
  /** When set, the room is bound to this project, so grants may not exclude it. */
  readonly boundProjectId?: ProjectId | null;
  readonly onChange: (next: MemberFolderAccess) => void;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const disabled = props.disabled === true;
  const noMounts = props.mounts.length === 0;
  const boundProjectId = props.boundProjectId ?? null;
  const normalizedValue: MemberFolderAccess =
    boundProjectId !== null && !memberFolderAccessIncludesProject(props.value, boundProjectId)
      ? { kind: "all_mounted" }
      : props.value;
  const setMode = (mode: MemberFolderAccess["kind"]) => {
    if (mode === "all_mounted") props.onChange({ kind: "all_mounted" });
    else if (mode === "none" && boundProjectId === null) props.onChange({ kind: "none" });
    else if (mode === "subset") props.onChange(startSubsetAccess(props.mounts));
  };
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">
        <T>Folder access</T>
      </span>
      <Select
        value={normalizedValue.kind}
        disabled={disabled}
        onValueChange={(value) => {
          if (value === "all_mounted" || value === "none" || value === "subset") {
            setMode(value);
          }
        }}
      >
        <SelectTrigger aria-label={gt`Folder access`}>
          <SelectValue>
            {normalizedValue.kind === "all_mounted" ? (
              <T>All mounted folders</T>
            ) : normalizedValue.kind === "none" ? (
              <T>No folders</T>
            ) : (
              <T>Selected folders</T>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="all_mounted">
            <T>All mounted folders</T>
          </SelectItem>
          {boundProjectId === null ? (
            <SelectItem value="none">
              <T>No folders</T>
            </SelectItem>
          ) : null}
          <SelectItem value="subset" disabled={noMounts}>
            <T>Selected folders</T>
          </SelectItem>
        </SelectPopup>
      </Select>
      {normalizedValue.kind === "subset" ? (
        noMounts ? (
          <p className="text-xs text-muted-foreground">
            <T>No folders mounted. This is a chat-only room.</T>
          </p>
        ) : (
          props.mounts.map((mount) => {
            const grant = memberFolderAccessMode(normalizedValue, mount.projectId);
            const effectiveGrant = mount.access === "read-only" ? "read-only" : grant;
            const lockedBound = boundProjectId === mount.projectId;
            return (
              <label
                key={mount.projectId}
                className="flex cursor-pointer items-center gap-2 text-xs"
              >
                <Checkbox
                  checked={grant !== null}
                  disabled={disabled || lockedBound}
                  onCheckedChange={(checked) =>
                    props.onChange(toggleSubsetFolder(normalizedValue, mount, checked === true))
                  }
                />
                <span className="truncate">{mount.title}</span>
                {effectiveGrant === null ? null : (
                  <Select
                    value={effectiveGrant}
                    disabled={disabled}
                    onValueChange={(mode) => {
                      if (mode === "read-only" || mode === "read-write") {
                        props.onChange(
                          setSubsetFolderAccess(normalizedValue, mount.projectId, mode),
                        );
                      }
                    }}
                  >
                    <SelectTrigger aria-label={`${gt`Folder access`}: ${mount.title}`}>
                      <SelectValue>
                        {effectiveGrant === "read-only" ? <T>Read-only</T> : <T>Read-write</T>}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="read-only">
                        <T>Read-only</T>
                      </SelectItem>
                      {mount.access === "read-only" ? null : (
                        <SelectItem value="read-write">
                          <T>Read-write</T>
                        </SelectItem>
                      )}
                    </SelectPopup>
                  </Select>
                )}
              </label>
            );
          })
        )
      ) : null}
    </div>
  );
}
