// 职责：定义房间目录挂载权限、成员目录授权计算与单一权威 RPC 权限清单 ROOM_ACTIONS。
// 边界：纯 Schema 与纯函数；客户端预检与服务端授权中间件均从 ROOM_ACTIONS 派生，避免双处维护漂移。
// 不变量：effectiveInstanceFolders 只能收敛不能放大房间挂载权限；botTemplates 管理操作固定要求 providers:manage（导入/导出额外叠加文件系统作用域）且禁止 bot_mcp 调用。
import * as Schema from "effect/Schema";

import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BOT_TEMPLATE_WS_METHODS } from "./botTemplate.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const RoomGroupEngineMode = Schema.Literals(["free_form", "moderated", "round_robin"]);
export type RoomGroupEngineMode = typeof RoomGroupEngineMode.Type;

export const RoomReplyPolicy = Schema.Literals(["mentions", "all"]);
export type RoomReplyPolicy = typeof RoomReplyPolicy.Type;

export const RoomMemberInstanceId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^rmi:[^\s]+$/u),
).pipe(Schema.brand("RoomMemberInstanceId"));
export type RoomMemberInstanceId = typeof RoomMemberInstanceId.Type;

export const RoomMemberStatus = Schema.Literals(["active", "removed"]);
export type RoomMemberStatus = typeof RoomMemberStatus.Type;

/** Tri-state override entry so overriding a field to `null` is unambiguous from inheriting the template default. */
export const makeOverrideEntrySchema = <S extends Schema.Top>(valueSchema: S) =>
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("inherit") }),
    Schema.Struct({ mode: Schema.Literal("override"), value: valueSchema }),
  ]);

export type OverrideEntry<T> =
  | { readonly mode: "inherit" }
  | { readonly mode: "override"; readonly value: T };

export const RoomMemberOverrides = Schema.Struct({
  displayName: Schema.optional(makeOverrideEntrySchema(TrimmedNonEmptyString)),
  persona: Schema.optional(makeOverrideEntrySchema(Schema.String)),
  defaultModel: Schema.optional(makeOverrideEntrySchema(ModelSelection)),
  runtimeModeLimit: Schema.optional(makeOverrideEntrySchema(RuntimeMode)),
  avatar: Schema.optional(makeOverrideEntrySchema(Schema.NullOr(TrimmedNonEmptyString))),
  systemPrompt: Schema.optional(makeOverrideEntrySchema(Schema.NullOr(Schema.String))),
  specialty: Schema.optional(makeOverrideEntrySchema(Schema.NullOr(TrimmedNonEmptyString))),
  allowMcp: Schema.optional(makeOverrideEntrySchema(Schema.Boolean)),
  allowedTools: Schema.optional(
    makeOverrideEntrySchema(Schema.NullOr(Schema.Array(TrimmedNonEmptyString))),
  ),
});
export type RoomMemberOverrides = typeof RoomMemberOverrides.Type;

export const RoomOrchestrationPolicy = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("router"),
    replyPolicy: RoomReplyPolicy,
    handoffLimit: NonNegativeInt,
    allowHandoffWithinCeiling: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    mode: Schema.Literal("group_engine"),
    engineMode: RoomGroupEngineMode,
    moderatorInstanceId: Schema.NullOr(RoomMemberInstanceId),
    maxTurnsPerRound: Schema.Int.check(Schema.isGreaterThan(0)),
    allowHandoffWithinCeiling: Schema.optional(Schema.Boolean),
  }),
]);
export type RoomOrchestrationPolicy = typeof RoomOrchestrationPolicy.Type;

export const RoomFolderAccessMode = Schema.Literals(["read-only", "read-write"]);
export type RoomFolderAccessMode = typeof RoomFolderAccessMode.Type;

export const RoomFolderMount = Schema.Struct({
  projectId: ProjectId,
  access: RoomFolderAccessMode,
  mountedAt: IsoDateTime,
  sortOrder: NonNegativeInt,
});
export type RoomFolderMount = typeof RoomFolderMount.Type;

export const MemberFolderGrant = Schema.Struct({
  projectId: ProjectId,
  access: RoomFolderAccessMode,
});
export type MemberFolderGrant = typeof MemberFolderGrant.Type;

export const MemberFolderAccess = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("all_mounted") }),
  Schema.Struct({
    kind: Schema.Literal("subset"),
    folders: Schema.Array(MemberFolderGrant),
  }),
]);
export type MemberFolderAccess = typeof MemberFolderAccess.Type;

const clampFolderAccess = (
  roomAccess: RoomFolderAccessMode,
  memberAccess: RoomFolderAccessMode,
): RoomFolderAccessMode =>
  roomAccess === "read-write" && memberAccess === "read-write" ? "read-write" : "read-only";

/**
 * Intersects a room's mounted folders with a member's folder grant.
 * Never grants a folder absent from `roomMounts`, and always clamps access to the narrower mode.
 */
export function effectiveInstanceFolders(
  roomMounts: ReadonlyArray<Pick<RoomFolderMount, "projectId" | "access">>,
  memberAccess: MemberFolderAccess,
): ReadonlyArray<MemberFolderGrant> {
  switch (memberAccess.kind) {
    case "none":
      return [];
    case "all_mounted":
      return roomMounts.map(({ projectId, access }) => ({ projectId, access }));
    case "subset": {
      const grantedByProject = new Map<ProjectId, RoomFolderAccessMode>();
      for (const entry of memberAccess.folders) {
        const existing = grantedByProject.get(entry.projectId);
        // Narrow on duplicate entries so a repeated projectId never widens access.
        grantedByProject.set(
          entry.projectId,
          existing === undefined ? entry.access : clampFolderAccess(existing, entry.access),
        );
      }
      const effective: Array<MemberFolderGrant> = [];
      for (const mount of roomMounts) {
        const memberGrant = grantedByProject.get(mount.projectId);
        if (memberGrant === undefined) continue;
        effective.push({
          projectId: mount.projectId,
          access: clampFolderAccess(mount.access, memberGrant),
        });
      }
      return effective;
    }
    default: {
      const _exhaustive: never = memberAccess;
      return _exhaustive;
    }
  }
}

/** Whether a member's folder grant includes the project a bound room belongs to. */
export function memberFolderAccessIncludesProject(
  memberAccess: MemberFolderAccess,
  projectId: ProjectId,
): boolean {
  switch (memberAccess.kind) {
    case "none":
      return false;
    case "all_mounted":
      return true;
    case "subset":
      return memberAccess.folders.some((folder) => folder.projectId === projectId);
    default: {
      const _exhaustive: never = memberAccess;
      return _exhaustive;
    }
  }
}

/**
 * Effective folders for a room bound to one project: the bound project is never excluded by a
 * member grant, so a stale `none`/excluding `subset` falls back only to the bound project's own
 * mount. A missing bound mount yields no folders so callers fail closed.
 */
export function effectiveInstanceFoldersForBoundProject(
  roomMounts: ReadonlyArray<Pick<RoomFolderMount, "projectId" | "access">>,
  memberAccess: MemberFolderAccess,
  boundProjectId: ProjectId,
): ReadonlyArray<MemberFolderGrant> {
  const effective = effectiveInstanceFolders(roomMounts, memberAccess);
  if (effective.some((folder) => folder.projectId === boundProjectId)) return effective;
  const boundMount = roomMounts.find((folder) => folder.projectId === boundProjectId);
  return boundMount === undefined
    ? []
    : [{ projectId: boundMount.projectId, access: boundMount.access }];
}

export const RoomMemberCapability = Schema.Literals([
  "room.read_timeline",
  "room.ask",
  "room.tell",
  "room.pin.write",
  "room.note.write",
  "room.context.read",
  "room.context.write",
]);
export type RoomMemberCapability = typeof RoomMemberCapability.Type;

export interface RoomActionPolicy {
  readonly requiredScopes: readonly [AuthEnvironmentScope, ...AuthEnvironmentScope[]];
  readonly destructive: boolean;
  readonly allowBotCaller: boolean;
}

export const ROOM_ACTIONS = {
  "bots.list": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.get": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.listNotes": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.create": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.update": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.remove": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  "bots.restore": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.previewUpgrade": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.upgrade": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.addNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.updateNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.removeNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "bots.sendMessage": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "bots.rotateSession": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.addBotMember": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesList]: {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesGet]: {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesGetVersion]: {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesListVersions]: {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesCreate]: {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesUpdate]: {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesClone]: {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesRemove]: {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesRestore]: {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory]: {
    requiredScopes: [AuthProvidersManageScope, AuthFilesystemReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  [BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory]: {
    requiredScopes: [AuthProvidersManageScope, AuthFilesystemWriteScope],
    destructive: false,
    allowBotCaller: false,
  },

  "rooms.listBots": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.list": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.get": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.timeline": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.context": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.botNotes": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.createBot": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.updateBot": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.create": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.addMember": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.removeMember": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.instantiateMember": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.updateMemberInstance": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.previewMemberUpgrade": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.upgradeMemberInstance": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.removeMemberInstance": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.bindProject": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.addFolder": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.removeFolder": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.setFolderAccess": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.updateOrchestration": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.listMemberNotes": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.addMemberNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.updateMemberNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.removeMemberNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.summon": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.postMessage": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.stop": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.archive": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.unarchive": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.delete": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.resume": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.acceptPending": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.updateMemberHeartbeat": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.runHeartbeatNow": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.wakeMember": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.addPin": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.removePin": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.addBotNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.updateBotNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.removeBotNote": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "rooms.rebuildSummary": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.rotateMemberSession": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.tasks.list": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.tasks.create": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.tasks.update": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.tasks.claim": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.decisions.list": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.decisions.create": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "rooms.decisions.answer": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.bind": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.launch": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.followUp": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.show": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.cancel": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "dispatch.answer": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.accept": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.merge": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.close": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "dispatch.stop": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: true,
    allowBotCaller: false,
  },
  "dispatch.inputs": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.inputAdmin": {
    requiredScopes: [AuthProvidersManageScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.receipts": {
    requiredScopes: [AuthOrchestrationReadScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.wait": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
  "dispatch.signal": {
    requiredScopes: [AuthOrchestrationOperateScope],
    destructive: false,
    allowBotCaller: false,
  },
} as const satisfies Readonly<Record<string, RoomActionPolicy>>;

export type RoomActionName = keyof typeof ROOM_ACTIONS;

export type RoomActionPrimaryScopes = {
  readonly [K in RoomActionName]: (typeof ROOM_ACTIONS)[K]["requiredScopes"][0];
};

export const ROOM_ACTION_PRIMARY_SCOPES = Object.fromEntries(
  (Object.entries(ROOM_ACTIONS) as ReadonlyArray<readonly [RoomActionName, RoomActionPolicy]>).map(
    ([method, policy]) => [method, policy.requiredScopes[0]],
  ),
) as RoomActionPrimaryScopes;

type GuardedRoomActionName = {
  [
    K in RoomActionName
  ]: (typeof ROOM_ACTIONS)[K]["requiredScopes"][0] extends typeof AuthOrchestrationReadScope
    ? never
    : K;
}[RoomActionName];

export type ClientGuardedRoomActionScopes = {
  readonly [K in GuardedRoomActionName]: (typeof ROOM_ACTIONS)[K]["requiredScopes"][0];
};

export const CLIENT_GUARDED_ROOM_ACTION_SCOPES = Object.fromEntries(
  (Object.entries(ROOM_ACTIONS) as ReadonlyArray<readonly [RoomActionName, RoomActionPolicy]>)
    .filter(([, policy]) => policy.requiredScopes[0] !== AuthOrchestrationReadScope)
    .map(([method, policy]) => [method, policy.requiredScopes[0]]),
) as ClientGuardedRoomActionScopes;
