// 职责：将旧默认 approval-required 房间的 ceiling 回填为活跃读写成员的最大 raw runtimeModeLimit，并同步升级仍停留在旧 effective 的既有成员线程。
// 边界：只读取 rooms/room_folders/room_member_instances/room_instance_threads 与线程投影/事件；不触碰模板、成员行或归档/legacy 房间。
// 不变量：只升不降；目标叠加 host thread 当前模式与组织 managedPolicy.limits.maxRuntimeMode；忽略 removed/损坏 JSON/只读挂载/scratch/read-only/归档线程；只升级 runtimeMode 仍等于旧 effective 的线程；重复执行安全；迁移阶段拿不到组织上限时由 options 显式传入并记录，启动对账器兜底。
import {
  MemberFolderAccess,
  ProjectId,
  RuntimeMode,
  effectiveInstanceFoldersForBoundProject,
  isRuntimeModeAbove,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeMemberFolderAccess = Schema.decodeUnknownOption(MemberFolderAccess);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const decodeRecord = (raw: string): Record<string, unknown> | null => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return null;
  const value = parsed.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
};

const rawRuntimeModeLimitOf = (baselineJson: string, overridesJson: string): RuntimeMode => {
  const overrides = decodeRecord(overridesJson);
  const override = overrides?.runtimeModeLimit;
  if (typeof override === "object" && override !== null && !Array.isArray(override)) {
    const entry = override as { readonly mode?: unknown; readonly value?: unknown };
    if (entry.mode === "override") {
      const decoded = decodeRuntimeMode(entry.value);
      return Option.isSome(decoded) ? decoded.value : "approval-required";
    }
  }
  const baseline = decodeRecord(baselineJson);
  const baselineLimit = decodeRuntimeMode(baseline?.runtimeModeLimit);
  return Option.isSome(baselineLimit) ? baselineLimit.value : "approval-required";
};

const parseMemberFolderAccess = (raw: string): MemberFolderAccess => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return { kind: "none" };
  const decoded = decodeMemberFolderAccess(parsed.value);
  return Option.isSome(decoded) ? decoded.value : { kind: "none" };
};

const minRuntimeMode = (first: RuntimeMode, ...rest: ReadonlyArray<RuntimeMode | undefined>) => {
  let strictest = first;
  for (const candidate of rest) {
    if (candidate !== undefined && isRuntimeModeAbove(strictest, candidate)) {
      strictest = candidate;
    }
  }
  return strictest;
};

export const applyF029RoomRuntimeModeCeilingBackfill = Effect.fn(
  "F029.applyRoomRuntimeModeCeilingBackfill",
)(function* (
  sql: SqlClient.SqlClient,
  options: { readonly managedMaxRuntimeMode?: RuntimeMode | undefined } = {},
) {
  const orgCeiling = options.managedMaxRuntimeMode;
  const rooms = yield* sql<{ readonly room_id: string; readonly host_runtime_mode: string | null }>`
      SELECT r.room_id, host_pt.runtime_mode AS host_runtime_mode
      FROM rooms r
      LEFT JOIN orchestration_v2_projection_threads host_pt
        ON host_pt.thread_id = r.host_thread_id AND host_pt.deleted_at IS NULL
      WHERE r.runtime_mode_ceiling = 'approval-required'
        AND r.archived_at IS NULL
        AND r.project_binding = 'project'
        AND r.host_thread_id IS NOT NULL
    `;
  for (const room of rooms) {
    const folderRows = yield* sql<{
      readonly project_id: string;
      readonly access: string;
    }>`
        SELECT project_id, access FROM room_folders
        WHERE room_id = ${room.room_id}
        ORDER BY sort_order ASC, project_id ASC
      `;
    const boundFolder = folderRows[0];
    if (boundFolder === undefined || boundFolder.access !== "read-write") continue;
    const boundProjectId = ProjectId.make(boundFolder.project_id);
    const mounts = folderRows.map((folder) => ({
      projectId: ProjectId.make(folder.project_id),
      access: folder.access === "read-only" ? ("read-only" as const) : ("read-write" as const),
    }));
    const hostRuntimeModeOption = decodeRuntimeMode(room.host_runtime_mode ?? "");
    const hostRuntimeMode: RuntimeMode = Option.isSome(hostRuntimeModeOption)
      ? hostRuntimeModeOption.value
      : "approval-required";
    const members = yield* sql<{
      readonly instance_id: string;
      readonly baseline_json: string;
      readonly overrides_json: string;
      readonly folder_access_json: string;
    }>`
        SELECT instance_id, baseline_json, overrides_json, folder_access_json
        FROM room_member_instances
        WHERE room_id = ${room.room_id} AND status = 'active'
      `;
    const memberById = new Map(members.map((member) => [member.instance_id, member]));
    const elevatedMemberIds = new Set<string>();
    let resolved: RuntimeMode = "approval-required";
    const rawLimitByMember = new Map<string, RuntimeMode>();
    for (const member of members) {
      const folderAccess = parseMemberFolderAccess(member.folder_access_json);
      const effectiveFolders = effectiveInstanceFoldersForBoundProject(
        mounts,
        folderAccess,
        boundProjectId,
      );
      const boundAccess = effectiveFolders.find(
        (folder) => folder.projectId === boundProjectId,
      )?.access;
      const raw = rawRuntimeModeLimitOf(member.baseline_json, member.overrides_json);
      rawLimitByMember.set(member.instance_id, raw);
      if (boundAccess !== "read-write") continue;
      elevatedMemberIds.add(member.instance_id);
      if (isRuntimeModeAbove(raw, resolved)) resolved = raw;
    }
    if (!isRuntimeModeAbove(resolved, "approval-required")) continue;
    const nextRoomCeiling = minRuntimeMode(resolved, orgCeiling);
    if (!isRuntimeModeAbove(nextRoomCeiling, "approval-required")) continue;
    yield* sql`
        UPDATE rooms SET runtime_mode_ceiling = ${nextRoomCeiling}
        WHERE room_id = ${room.room_id} AND runtime_mode_ceiling = 'approval-required'
      `;
    const threads = yield* sql<{
      readonly thread_id: string;
      readonly instance_id: string;
      readonly project_id: string;
      readonly binding_kind: string;
      readonly current_runtime_mode: string;
    }>`
        SELECT rit.thread_id, rit.instance_id, rit.project_id, rit.binding_kind,
               pt.runtime_mode AS current_runtime_mode
        FROM room_instance_threads rit
        JOIN room_member_instances rmi
          ON rmi.room_id = rit.room_id AND rmi.instance_id = rit.instance_id
        JOIN orchestration_v2_projection_threads pt ON pt.thread_id = rit.thread_id
        WHERE rit.room_id = ${room.room_id}
          AND rit.binding_status = 'active'
          AND rmi.status = 'active'
          AND rit.thread_id NOT LIKE 'pending:%'
          AND pt.runtime_mode = 'approval-required'
          AND pt.deleted_at IS NULL
          AND pt.archived_at IS NULL
      `;
    for (const thread of threads) {
      if (thread.binding_kind === "scratch") continue;
      if (!elevatedMemberIds.has(thread.instance_id)) continue;
      const member = memberById.get(thread.instance_id);
      if (member === undefined) continue;
      const folderAccess = parseMemberFolderAccess(member.folder_access_json);
      const effectiveFolders = effectiveInstanceFoldersForBoundProject(
        mounts,
        folderAccess,
        boundProjectId,
      );
      const threadFolderAccess = effectiveFolders.find(
        (folder) => folder.projectId === thread.project_id,
      )?.access;
      if (threadFolderAccess !== "read-write") continue;
      const raw = rawLimitByMember.get(thread.instance_id) ?? "approval-required";
      const nextMode = minRuntimeMode(raw, nextRoomCeiling, hostRuntimeMode, orgCeiling);
      if (!isRuntimeModeAbove(nextMode, "approval-required")) continue;
      yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET runtime_mode = ${nextMode},
              payload_json = CASE WHEN json_valid(payload_json)
                THEN json_set(payload_json, '$.runtimeMode', ${nextMode})
                ELSE payload_json END
          WHERE thread_id = ${thread.thread_id}
            AND runtime_mode = 'approval-required'
        `;
      yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_set(payload_json, '$.runtimeMode', ${nextMode})
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${thread.thread_id}
            AND event_type LIKE 'thread.%'
            AND json_valid(payload_json)
            AND CASE WHEN json_type(payload_json, '$.runtimeMode') = 'text'
              THEN json_extract(payload_json, '$.runtimeMode') = 'approval-required'
              ELSE 0 END
        `;
    }
  }
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.logInfo(
    "F029: organization runtime ceiling is unavailable during migration; startup reconciliation will enforce managed policy.",
  );
  yield* applyF029RoomRuntimeModeCeilingBackfill(sql);
});
