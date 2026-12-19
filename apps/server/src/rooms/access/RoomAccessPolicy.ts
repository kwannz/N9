// 职责：基于 F017 房间实例与目录表实现真实 ThreadAccessPolicyPort，供 Orchestrator 与 RuntimePolicyV2 实时强制执行。
// 边界：只读 SQLite 中 rooms、room_folders、room_member_instances、room_instance_threads，不写状态；Orchestrator.layer 仍不依赖本模块或 SqlClient。
// 不变量：未绑定线程返回 unmanaged；已移除实例或 detached 线程返回 tombstoned；活跃成员的生效上限取房间 ceiling 与实例有效 runtimeModeLimit 的更严值，0-folder 必带独立 scratchDir。
import {
  BotTemplateSpec,
  MemberFolderAccess,
  ProjectId,
  RoomFolderAccessMode,
  RoomId,
  RoomMemberCapability,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomOrchestrationPolicy,
  RuntimeMode,
  effectiveInstanceFolders,
  type ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveEffectiveMemberConfig } from "../memberUpgrade.ts";
import {
  ThreadAccessPolicyPort,
  type ThreadAccessPolicyPortShape,
  type ThreadAccessResolution,
} from "./ThreadAccessPolicyPort.ts";

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeSpec = Schema.decodeUnknownOption(BotTemplateSpec);
const decodeOverrides = Schema.decodeUnknownOption(RoomMemberOverrides);
const decodeFolderAccess = Schema.decodeUnknownOption(MemberFolderAccess);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeFolderMode = Schema.decodeUnknownOption(RoomFolderAccessMode);
const decodeOrchestration = Schema.decodeUnknownOption(RoomOrchestrationPolicy);
const decodeCapabilities = Schema.decodeUnknownOption(Schema.Array(RoomMemberCapability));

interface ThreadBindingRow {
  readonly room_id: string;
  readonly instance_id: string;
  readonly project_id: string;
  readonly binding_kind: string;
  readonly binding_status: string;
  readonly scratch_dir: string | null;
  readonly member_status: string;
  readonly baseline_json: string;
  readonly overrides_json: string;
  readonly folder_access_json: string;
  readonly runtime_mode_ceiling: string;
  readonly archived_at: string | null;
  readonly capabilities_json: string;
  readonly orchestration_json: string;
}

interface DeletedTombstoneRow {
  readonly room_id: string;
  readonly instance_id: string;
}

interface RoomFolderRow {
  readonly project_id: string;
  readonly access: string;
}

const parseJsonOrDefault = <A>(
  raw: string,
  decode: (u: unknown) => Option.Option<A>,
  fallback: A,
): A => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return fallback;
  const decoded = decode(parsed.value);
  return Option.isSome(decoded) ? decoded.value : fallback;
};

const parseCapabilities = (raw: string): ReadonlyArray<RoomMemberCapability> => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return [];
  return Option.getOrElse(decodeCapabilities(parsed.value), () => []);
};

const makeRoomAccessPolicy = Effect.fn("RoomAccessPolicy.make")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const resolveThreadAccess = Effect.fn("RoomAccessPolicy.resolveThreadAccess")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<ThreadAccessResolution, unknown> {
    const bindings = yield* sql<ThreadBindingRow>`
      SELECT
        rit.room_id,
        rit.instance_id,
        rit.project_id,
        rit.binding_kind,
        rit.binding_status,
        rit.scratch_dir,
        rmi.status AS member_status,
        rmi.baseline_json,
        rmi.overrides_json,
        rmi.folder_access_json,
        rmi.capabilities_json,
        r.runtime_mode_ceiling,
        r.archived_at,
        r.orchestration_json
      FROM room_instance_threads rit
      JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
      JOIN rooms r ON r.room_id = rit.room_id
      WHERE rit.thread_id = ${threadId}
      LIMIT 1
    `;

    const row = bindings[0];
    if (row === undefined) {
      const deletedTombstones = yield* sql<DeletedTombstoneRow>`
        SELECT room_id, instance_id
        FROM room_deleted_tombstoned_threads
        WHERE thread_id = ${threadId}
        LIMIT 1
      `;
      const deleted = deletedTombstones[0];
      if (deleted !== undefined) {
        return {
          kind: "tombstoned",
          roomId: RoomId.make(deleted.room_id),
          instanceId: RoomMemberInstanceId.make(deleted.instance_id),
        } as const;
      }
      return { kind: "unmanaged" } as const;
    }

    const roomId = RoomId.make(row.room_id);
    const instanceId = RoomMemberInstanceId.make(row.instance_id);

    if (
      row.member_status === "removed" ||
      row.binding_status !== "active" ||
      row.archived_at !== null
    ) {
      return {
        kind: "tombstoned",
        roomId,
        instanceId,
      } as const;
    }

    const folderRows = yield* sql<RoomFolderRow>`
      SELECT project_id, access
      FROM room_folders
      WHERE room_id = ${row.room_id}
      ORDER BY sort_order ASC, project_id ASC
    `;

    const roomMounts = folderRows.map((f) => ({
      projectId: ProjectId.make(f.project_id),
      access: Option.getOrElse(decodeFolderMode(f.access), () => "read-only" as const),
    }));

    const memberFolderAccess = parseJsonOrDefault<MemberFolderAccess>(
      row.folder_access_json,
      decodeFolderAccess,
      { kind: "none" },
    );
    const effectiveFolders = effectiveInstanceFolders(roomMounts, memberFolderAccess);
    const allowedFolders = new Map<ProjectId, RoomFolderAccessMode>(
      effectiveFolders.map((entry) => [entry.projectId, entry.access]),
    );

    const roomCeiling = Option.getOrElse(
      decodeRuntimeMode(row.runtime_mode_ceiling),
      () => "approval-required" as const,
    );
    const parsedBaseline = decodeUnknownJson(row.baseline_json).pipe(Option.flatMap(decodeSpec));
    const overrides = parseJsonOrDefault<RoomMemberOverrides>(
      row.overrides_json,
      decodeOverrides,
      {},
    );

    let effectiveRuntimeModeCeiling: RuntimeMode = "approval-required";
    let allowMcp = false;
    let allowedTools: ReadonlyArray<string> | null = null;
    if (Option.isSome(parsedBaseline)) {
      const effective = resolveEffectiveMemberConfig(parsedBaseline.value, overrides, roomCeiling);
      effectiveRuntimeModeCeiling = effective.effectiveRuntimeModeLimit;
      allowMcp = effective.allowMcp;
      allowedTools = effective.allowedTools;
    }

    const capabilities = parseCapabilities(row.capabilities_json);
    const orchestration = Option.getOrUndefined(
      decodeUnknownJson(row.orchestration_json).pipe(Option.flatMap(decodeOrchestration)),
    );

    const isScratchZeroFolder =
      row.binding_kind === "scratch" || roomMounts.length === 0 || allowedFolders.size === 0;
    const trimmedScratchDir = row.scratch_dir?.trim();

    return {
      kind: "active_room_member",
      roomId,
      instanceId,
      effectiveRuntimeModeCeiling,
      allowedFolders,
      isScratchZeroFolder,
      boundProjectId: ProjectId.make(row.project_id),
      ...(trimmedScratchDir !== undefined && trimmedScratchDir.length > 0
        ? { scratchDir: trimmedScratchDir }
        : {}),
      allowMcp,
      ...(allowedTools === null ? {} : { allowedTools }),
      capabilities,
      ...(orchestration === undefined ? {} : { orchestration }),
    } as const;
  }, Effect.orDie);

  return {
    resolveThreadAccess,
  } satisfies ThreadAccessPolicyPortShape;
});

export const layer = Layer.effect(ThreadAccessPolicyPort, makeRoomAccessPolicy());
