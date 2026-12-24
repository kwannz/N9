// 职责：服务端内部启动期对账器，扫描所有活跃 Room 成员线程并将超过生效上限的 runtimeMode 夹紧至合法值。
// 边界：不暴露给 WS 或 MCP；依赖 SqlClient、ThreadAccessPolicyPort 与 OrchestratorV2，仅在服务端启动或显式内部测试中调用。
// 不变量：只降不升；遇到缺失投影或非法线程记录日志并继续，不中断其他成员线程夹紧。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto randomUUID for unique reconcile commandIds.
import * as NodeCrypto from "node:crypto";
import { CommandId, ProjectId, ThreadId, isRuntimeModeAbove } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadAccessPolicyPort,
  evaluateRoomThreadAccessPolicy,
} from "./access/ThreadAccessPolicyPort.ts";

export interface ReconcileRoomRuntimeModesResult {
  readonly scanned: number;
  readonly clamped: ReadonlyArray<ThreadId>;
}

/** Server-internal startup reconciler; never exposed to WS or MCP callers. */
export const reconcileRoomRuntimeModes = Effect.fn("RoomRuntimeModeReconciler.reconcile")(
  function* (): Effect.fn.Return<
    ReconcileRoomRuntimeModesResult,
    never,
    SqlClient.SqlClient | Orchestrator.OrchestratorV2
  > {
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const policyPort = yield* ThreadAccessPolicyPort;
    if (policyPort === undefined) {
      return { scanned: 0, clamped: [] };
    }
    const maybeSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const managedPolicy = Option.isSome(maybeSettings)
      ? maybeSettings.value.managedPolicy
      : undefined;
    if (Option.isNone(maybeSettings)) {
      yield* Effect.logWarning(
        "Room runtime mode reconciler could not read managed policy; organization ceiling is not applied.",
      );
    }

    const activeThreads = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
    }>`
      SELECT rit.thread_id, rit.project_id
      FROM room_instance_threads rit
      JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
      WHERE rit.binding_status = 'active'
        AND rmi.status <> 'removed'
      UNION
      SELECT a.thread_id, COALESCE(
          a.project_id,
          (SELECT f.project_id FROM room_folders f
           WHERE f.room_id = a.room_id
           ORDER BY f.sort_order ASC, f.project_id ASC LIMIT 1)
        ) AS project_id
      FROM room_dispatch_attempts a
      JOIN rooms r ON r.room_id = a.room_id
      WHERE a.thread_id IS NOT NULL
        AND a.live = 1
        AND a.thread_id NOT LIKE 'pending:%'
      ORDER BY thread_id ASC
    `.pipe(Effect.orDie);

    const clamped: Array<ThreadId> = [];
    for (const row of activeThreads) {
      const threadId = ThreadId.make(row.thread_id);
      const access = yield* policyPort.resolveThreadAccess(threadId);
      if (access.kind !== "active_room_member") continue;

      const records = yield* orchestrator.getThreadRecords(threadId, []).pipe(Effect.option);
      if (records._tag === "None") continue;

      const thread = records.value.thread;
      const evaluated = evaluateRoomThreadAccessPolicy({
        access,
        threadId,
        projectId: thread.projectId ?? ProjectId.make(row.project_id),
        managedMaxRuntimeMode: managedPolicy?.limits?.maxRuntimeMode,
        managedOrganization: managedPolicy?.organization,
      });
      const targetMode =
        evaluated.kind === "allowed" ? evaluated.maxRuntimeMode : "approval-required";
      if (!isRuntimeModeAbove(thread.runtimeMode, targetMode)) continue;

      const result = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(
            `reconcile:room-mode:${threadId}:${targetMode}:${NodeCrypto.randomUUID()}`,
          ),
          threadId,
          runtimeMode: targetMode,
        })
        .pipe(Effect.option);
      if (result._tag === "Some") {
        clamped.push(threadId);
        yield* Effect.logInfo("Room runtime mode reconciler clamped a member thread.", {
          threadId,
          from: thread.runtimeMode,
          to: targetMode,
          organization: managedPolicy?.organization,
        });
      } else {
        yield* Effect.logWarning("Room runtime mode reconciler could not clamp a member thread.", {
          threadId,
          targetMode,
          organization: managedPolicy?.organization,
        });
      }
    }

    return {
      scanned: activeThreads.length,
      clamped,
    };
  },
);
