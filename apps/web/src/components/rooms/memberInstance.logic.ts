// 职责：成员实例纯逻辑：目录授权子集编辑、三方升级字段格式化。
// 边界：只处理契约值与展示文本，不发请求、不依赖 React。
import {
  type BotTemplateSpec,
  type MemberFolderAccess,
  type ProjectId,
  type RoomFolderAccessMode,
  type RoomMemberUpgradeField,
} from "@n9tools/contracts";

export interface MemberFolderMountLike {
  readonly projectId: ProjectId;
  readonly access: RoomFolderAccessMode;
}

export function memberFolderAccessMode(
  access: MemberFolderAccess,
  projectId: ProjectId,
): RoomFolderAccessMode | null {
  switch (access.kind) {
    case "none":
      return null;
    case "all_mounted":
      return null;
    case "subset":
      return access.folders.find((folder) => folder.projectId === projectId)?.access ?? null;
  }
}

export function startSubsetAccess(
  mounts: ReadonlyArray<MemberFolderMountLike>,
): MemberFolderAccess {
  return {
    kind: "subset",
    folders: mounts.map(({ projectId, access }) => ({ projectId, access })),
  };
}

export function toggleSubsetFolder(
  access: MemberFolderAccess,
  mount: MemberFolderMountLike,
  granted: boolean,
): MemberFolderAccess {
  switch (access.kind) {
    case "none":
      return granted
        ? { kind: "subset", folders: [{ projectId: mount.projectId, access: mount.access }] }
        : access;
    case "all_mounted":
      return granted ? access : { kind: "subset", folders: [] };
    case "subset": {
      const folders = access.folders.filter((folder) => folder.projectId !== mount.projectId);
      return granted
        ? {
            kind: "subset",
            folders: [...folders, { projectId: mount.projectId, access: mount.access }],
          }
        : { kind: "subset", folders };
    }
  }
}

export function setSubsetFolderAccess(
  access: MemberFolderAccess,
  projectId: ProjectId,
  mode: RoomFolderAccessMode,
): MemberFolderAccess {
  if (access.kind !== "subset") return access;
  return {
    kind: "subset",
    folders: access.folders.map((folder) =>
      folder.projectId === projectId ? { ...folder, access: mode } : folder,
    ),
  };
}

export function roomMemberUpgradeFieldValue(
  spec: BotTemplateSpec | undefined,
  field: RoomMemberUpgradeField,
): unknown {
  if (spec === undefined) return undefined;
  switch (field) {
    case "persona":
      return spec.persona;
    case "defaultModel":
      return spec.defaultModel;
    case "runtimeModeLimit":
      return spec.runtimeModeLimit;
    case "avatar":
      return spec.avatar ?? null;
    case "systemPrompt":
      return spec.systemPrompt ?? null;
    case "specialty":
      return spec.specialty ?? null;
    case "allowMcp":
      return spec.allowMcp;
    case "allowedTools":
      return spec.allowedTools ?? null;
  }
}

export function formatUpgradeFieldValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return value.length === 0 ? "[]" : value.join(", ");
  if (typeof value === "object" && "model" in value && "instanceId" in value) {
    const model = (value as { readonly model: unknown; readonly instanceId: unknown }).model;
    const instanceId = (value as { readonly model: unknown; readonly instanceId: unknown })
      .instanceId;
    return `${String(model)} · ${String(instanceId)}`;
  }
  return JSON.stringify(value);
}
