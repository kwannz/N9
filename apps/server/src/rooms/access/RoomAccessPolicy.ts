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
  effectiveInstanceFoldersForBoundProject,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { memberThreadRuntimeCeiling, resolveEffectiveMemberConfig } from "../memberUpgrade.ts";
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
  readonly host_runtime_mode: string | null;
  readonly capabilities_json: string;
  readonly orchestration_json: string;
  readonly project_binding: string;
}

interface DeletedTombstoneRow {
  readonly room_id: string;
  readonly instance_id: string;
}

interface DispatchThreadRow {
  readonly room_id: string;
  readonly instance_id: string | null;
  readonly dispatch_id: string;
  readonly task_id: string;
  readonly phase: string;
  readonly project_id: string | null;
  readonly route_generation: number;
  readonly runtime_mode_ceiling: string;
  readonly archived_at: string | null;
  readonly host_runtime_mode: string | null;
  readonly orchestration_json: string;
  readonly paused: number;
  readonly room_route_generation: number;
  readonly member_status: string | null;
  readonly baseline_json: string | null;
  readonly overrides_json: string | null;
  readonly folder_access_json: string | null;
  readonly capabilities_json: string | null;
  readonly project_binding: string;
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

export const makeRoomAccessPolicy = Effect.fn("RoomAccessPolicy.make")(function* () {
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
        host_pt.runtime_mode AS host_runtime_mode,
        r.orchestration_json,
        r.project_binding
      FROM room_instance_threads rit
      JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
      JOIN rooms r ON r.room_id = rit.room_id
      LEFT JOIN orchestration_v2_projection_threads host_pt
        ON host_pt.thread_id = r.host_thread_id AND host_pt.deleted_at IS NULL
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
      const dispatchRows = yield* sql<DispatchThreadRow>`
        SELECT
          a.room_id,
          a.instance_id,
          a.dispatch_id,
          a.task_id,
          a.phase,
          a.project_id,
          a.route_generation,
          r.runtime_mode_ceiling,
          r.archived_at,
          host_pt.runtime_mode AS host_runtime_mode,
          r.orchestration_json,
          r.project_binding,
          r.paused,
          r.route_generation AS room_route_generation,
          rmi.status AS member_status,
          rmi.baseline_json,
          rmi.overrides_json,
          rmi.folder_access_json,
          rmi.capabilities_json
        FROM room_dispatch_attempts a
        JOIN rooms r ON r.room_id = a.room_id
        LEFT JOIN room_member_instances rmi ON rmi.instance_id = a.instance_id
        LEFT JOIN orchestration_v2_projection_threads host_pt
          ON host_pt.thread_id = r.host_thread_id AND host_pt.deleted_at IS NULL
        WHERE a.thread_id = ${threadId}
        ORDER BY a.live DESC, a.updated_at DESC, a.dispatch_id ASC
        LIMIT 1
      `.pipe(
        Effect.orElseSucceed(
          () =>
            [
              {
                room_id: "unknown",
                instance_id: null,
                dispatch_id: "unknown",
                task_id: "unknown",
                phase: "unknown",
                project_id: null,
                route_generation: 0,
                runtime_mode_ceiling: "approval-required",
                archived_at: "unknown",
                host_runtime_mode: null,
                orchestration_json: "{}",
                project_binding: "legacy",
                paused: 1,
                room_route_generation: 0,
                member_status: null,
                baseline_json: null,
                overrides_json: null,
                folder_access_json: null,
                capabilities_json: null,
              },
            ] as ReadonlyArray<DispatchThreadRow>,
        ),
      );
      const dispatchRow = dispatchRows[0];
      if (dispatchRow === undefined) {
        if (String(threadId).startsWith("dispatch-thread:")) {
          return {
            kind: "tombstoned",
            roomId: RoomId.make("unknown"),
            instanceId: RoomMemberInstanceId.make("rmi:dispatch:unknown"),
          } as const;
        }
        return { kind: "unmanaged" } as const;
      }
      const dispatchRoomId = RoomId.make(dispatchRow.room_id);
      const dispatchInstanceId =
        dispatchRow.instance_id !== null
          ? RoomMemberInstanceId.make(dispatchRow.instance_id)
          : RoomMemberInstanceId.make(`rmi:dispatch:${dispatchRow.dispatch_id}`);
      if (
        dispatchRow.archived_at !== null ||
        dispatchRow.paused !== 0 ||
        dispatchRow.route_generation !== dispatchRow.room_route_generation ||
        (dispatchRow.instance_id !== null && dispatchRow.member_status !== "active")
      ) {
        return {
          kind: "tombstoned",
          roomId: dispatchRoomId,
          instanceId: dispatchInstanceId,
        } as const;
      }
      if (dispatchRow.project_binding !== "project") {
        return {
          kind: "tombstoned",
          roomId: dispatchRoomId,
          instanceId: dispatchInstanceId,
          reason: "legacy_room",
        } as const;
      }
      const dispatchFolders = yield* sql<RoomFolderRow>`
        SELECT project_id, access
        FROM room_folders
        WHERE room_id = ${dispatchRow.room_id}
        ORDER BY sort_order ASC, project_id ASC
      `;
      const dispatchMounts = dispatchFolders.map((folder) => ({
        projectId: ProjectId.make(folder.project_id),
        access: Option.getOrElse(decodeFolderMode(folder.access), () => "read-only" as const),
      }));
      const dispatchMemberAccess =
        dispatchRow.instance_id === null
          ? ({ kind: "all_mounted" } as const)
          : parseJsonOrDefault<MemberFolderAccess>(
              dispatchRow.folder_access_json ?? "{}",
              decodeFolderAccess,
              { kind: "none" },
            );
      const dispatchBoundProject =
        dispatchRow.project_binding === "project" && dispatchRow.project_id !== null
          ? ProjectId.make(dispatchRow.project_id)
          : null;
      const dispatchEffective =
        dispatchBoundProject === null
          ? effectiveInstanceFolders(dispatchMounts, dispatchMemberAccess)
          : effectiveInstanceFoldersForBoundProject(
              dispatchMounts,
              dispatchMemberAccess,
              dispatchBoundProject,
            );
      const dispatchAllowed = new Map<ProjectId, RoomFolderAccessMode>(
        dispatchEffective.map((entry) => [entry.projectId, entry.access]),
      );
      const dispatchCeiling = Option.getOrElse(
        decodeRuntimeMode(dispatchRow.runtime_mode_ceiling),
        () => "approval-required" as const,
      );
      const dispatchOrchestration = Option.getOrUndefined(
        decodeUnknownJson(dispatchRow.orchestration_json).pipe(Option.flatMap(decodeOrchestration)),
      );
      const dispatchHostRuntimeMode = Option.getOrElse(
        decodeRuntimeMode(dispatchRow.host_runtime_mode ?? ""),
        () => "approval-required" as const,
      );
      const dispatchBoundedCeiling = memberThreadRuntimeCeiling(
        dispatchCeiling,
        dispatchHostRuntimeMode,
      );
      let dispatchEffectiveCeiling: RuntimeMode = dispatchBoundedCeiling;
      let dispatchAllowMcp = true;
      let dispatchAllowedTools: ReadonlyArray<string> | null = null;
      let dispatchCapabilities: ReadonlyArray<RoomMemberCapability> = [];
      if (dispatchRow.instance_id !== null) {
        const parsedBaseline =
          dispatchRow.baseline_json === null
            ? Option.none()
            : decodeUnknownJson(dispatchRow.baseline_json).pipe(Option.flatMap(decodeSpec));
        if (Option.isSome(parsedBaseline)) {
          const overrides = parseJsonOrDefault<RoomMemberOverrides>(
            dispatchRow.overrides_json ?? "{}",
            decodeOverrides,
            {},
          );
          const effective = resolveEffectiveMemberConfig(
            parsedBaseline.value,
            overrides,
            dispatchBoundedCeiling,
          );
          dispatchEffectiveCeiling = effective.effectiveRuntimeModeLimit;
          dispatchAllowMcp = effective.allowMcp;
          dispatchAllowedTools = effective.allowedTools;
          dispatchCapabilities = parseCapabilities(dispatchRow.capabilities_json ?? "[]");
        } else {
          dispatchEffectiveCeiling = "approval-required";
          dispatchAllowMcp = false;
          dispatchAllowedTools = [];
        }
      }
      return {
        kind: "active_room_member",
        roomId: dispatchRoomId,
        instanceId: dispatchInstanceId,
        effectiveRuntimeModeCeiling: dispatchEffectiveCeiling,
        hostThreadRuntimeMode: dispatchHostRuntimeMode,
        allowedFolders: dispatchAllowed,
        isScratchZeroFolder: dispatchMounts.length === 0 || dispatchAllowed.size === 0,
        boundProjectId: ProjectId.make(dispatchRow.project_id ?? "dispatch"),
        allowMcp: dispatchAllowMcp,
        ...(dispatchAllowedTools === null ? {} : { allowedTools: dispatchAllowedTools }),
        capabilities: dispatchCapabilities,
        ...(dispatchOrchestration === undefined ? {} : { orchestration: dispatchOrchestration }),
      } as const;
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
    if (row.project_binding !== "project") {
      return {
        kind: "tombstoned",
        roomId,
        instanceId,
        reason: "legacy_room",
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
    const boundProjectId = ProjectId.make(row.project_id);
    const effectiveFolders =
      row.project_binding === "project"
        ? effectiveInstanceFoldersForBoundProject(roomMounts, memberFolderAccess, boundProjectId)
        : effectiveInstanceFolders(roomMounts, memberFolderAccess);
    const allowedFolders = new Map<ProjectId, RoomFolderAccessMode>(
      effectiveFolders.map((entry) => [entry.projectId, entry.access]),
    );

    const roomCeiling = Option.getOrElse(
      decodeRuntimeMode(row.runtime_mode_ceiling),
      () => "approval-required" as const,
    );
    const hostThreadRuntimeMode = Option.getOrElse(
      decodeRuntimeMode(row.host_runtime_mode ?? ""),
      () => "approval-required" as const,
    );
    const boundedRoomCeiling = memberThreadRuntimeCeiling(roomCeiling, hostThreadRuntimeMode);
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
      const effective = resolveEffectiveMemberConfig(
        parsedBaseline.value,
        overrides,
        boundedRoomCeiling,
      );
      effectiveRuntimeModeCeiling = effective.effectiveRuntimeModeLimit;
      allowMcp = effective.allowMcp;
      allowedTools = effective.allowedTools;
    }

    const capabilities = parseCapabilities(row.capabilities_json);
    const orchestration = Option.getOrUndefined(
      decodeUnknownJson(row.orchestration_json).pipe(Option.flatMap(decodeOrchestration)),
    );

    const isScratchZeroFolder =
      row.project_binding !== "project" &&
      (row.binding_kind === "scratch" || roomMounts.length === 0 || allowedFolders.size === 0);
    const trimmedScratchDir = row.scratch_dir?.trim();

    return {
      kind: "active_room_member",
      roomId,
      instanceId,
      effectiveRuntimeModeCeiling,
      hostThreadRuntimeMode,
      allowedFolders,
      isScratchZeroFolder,
      boundProjectId,
      ...(trimmedScratchDir !== undefined && trimmedScratchDir.length > 0
        ? { scratchDir: trimmedScratchDir }
        : {}),
      allowMcp,
      ...(allowedTools === null ? {} : { allowedTools }),
      capabilities,
      ...(orchestration === undefined ? {} : { orchestration }),
    } as const;
  }, Effect.orDie);

  const listRoomMemberThreadsForHost = Effect.fn("RoomAccessPolicy.listRoomMemberThreadsForHost")(
    function* (hostThreadId: ThreadId) {
      const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT rit.thread_id
      FROM rooms r
      JOIN room_instance_threads rit ON rit.room_id = r.room_id
      JOIN room_member_instances rmi
        ON rmi.room_id = rit.room_id AND rmi.instance_id = rit.instance_id
      WHERE r.host_thread_id = ${hostThreadId}
        AND rit.binding_status = 'active'
        AND rmi.status = 'active'
        AND rit.thread_id <> r.host_thread_id
        AND rit.thread_id NOT LIKE 'pending:%'
      UNION
      SELECT a.thread_id
      FROM rooms r
      JOIN room_dispatch_attempts a ON a.room_id = r.room_id
      WHERE r.host_thread_id = ${hostThreadId}
        AND a.thread_id IS NOT NULL
        AND a.live = 1
        AND a.thread_id <> r.host_thread_id
        AND a.thread_id NOT LIKE 'pending:%'
      ORDER BY thread_id ASC
    `.pipe(Effect.orDie);
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
  );

  return {
    resolveThreadAccess,
    listRoomMemberThreadsForHost,
  } satisfies ThreadAccessPolicyPortShape;
});

export const layer = Layer.effect(ThreadAccessPolicyPort, makeRoomAccessPolicy());
