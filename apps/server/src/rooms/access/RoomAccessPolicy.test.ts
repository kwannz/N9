// 职责：RoomAccessPolicy dispatch 回退回归：覆盖全部相位、paused/route_generation 与 ceiling fail-closed。
import { assert, describe, it } from "@effect/vitest";
import { RoomId, ThreadId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import { seedDispatchRoom } from "../../dispatch/testHarness.ts";
import * as RoomAccessPolicy from "./RoomAccessPolicy.ts";
import {
  evaluateRoomThreadAccessPolicy,
  resolveThreadAccessOrUnmanaged,
} from "./ThreadAccessPolicyPort.ts";

const ROOM = RoomId.make("room-1");
const PHASES = [
  "placing",
  "running",
  "rest",
  "lost",
  "completed_unreported",
  "failed",
  "review_pending",
  "accepted",
  "cancel_requested",
  "stop_unknown",
  "canceled",
] as const;

const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = Layer.merge(sqliteLayer, RoomAccessPolicy.layer.pipe(Layer.provide(sqliteLayer)));

const resolve = (threadId: string) => resolveThreadAccessOrUnmanaged(ThreadId.make(threadId));

describe("RoomAccessPolicy dispatch fallback", () => {
  it.effect("covers all dispatch phases and fences pause/generation drift", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* seedDispatchRoom({});
      const now = "2026-09-01T00:00:00.000Z";

      yield* sql`
        INSERT INTO room_dispatch_bindings (
          binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
          version, closed, state_json, created_at, updated_at
        ) VALUES ('b1', ${ROOM}, 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO room_dispatch_attempts (
          dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
          lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
          placement_status, cleanup_state, created_at, updated_at
        ) VALUES (
          'att-1', 'b1', ${ROOM}, NULL, 'A', 1, 'cancel_requested', 1,
          'boot', 0, 1, '{"roomId":"room-1","routeGeneration":1,"instanceId":null,"threadId":"dispatch-thread:att-1"}',
          'proj-1', 'dispatch-thread:att-1', 'placed', 'none', ${now}, ${now}
        )
      `;

      for (const phase of PHASES) {
        yield* sql`UPDATE room_dispatch_attempts SET phase = ${phase} WHERE dispatch_id = 'att-1'`;
        const resolution = yield* resolve("dispatch-thread:att-1");
        assert.equal(resolution.kind, "active_room_member");
        if (resolution.kind === "active_room_member") {
          assert.isTrue(resolution.allowedFolders.has("proj-1" as never));
          assert.isTrue(resolution.allowMcp);
        }
      }

      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`UPDATE room_dispatch_attempts SET instance_id = 'rmi:member-1' WHERE dispatch_id = 'att-1'`;
      yield* sql`
        INSERT INTO room_member_instances (
          instance_id, room_id, template_id, pinned_version, status, display_name,
          baseline_json, overrides_json, folder_access_json, capabilities_json,
          joined_at, created_at, updated_at
        ) VALUES (
          'rmi:member-1', ${ROOM}, 'tpl:test', 1, 'active', 'Member',
          '{"persona":"p","defaultModel":{"instanceId":"n9","model":"deepseek-chat"},"runtimeModeLimit":"approval-required","allowMcp":false,"allowedTools":["ctx_read_input"],"skills":[],"seedNotes":[]}',
          '{}', '{"kind":"all_mounted"}', '[]', ${now}, ${now}, ${now}
        )
      `;
      const constrained = yield* resolve("dispatch-thread:att-1");
      assert.equal(constrained.kind, "active_room_member");
      if (constrained.kind === "active_room_member") {
        assert.equal(constrained.effectiveRuntimeModeCeiling, "approval-required");
        assert.isFalse(constrained.allowMcp);
        assert.deepEqual(constrained.allowedTools, ["ctx_read_input"]);
        assert.isTrue(constrained.allowedFolders.has("proj-1" as never));
      }

      yield* sql`UPDATE room_member_instances SET baseline_json = '{}' WHERE instance_id = 'rmi:member-1'`;
      const invalidBaseline = yield* resolve("dispatch-thread:att-1");
      assert.equal(invalidBaseline.kind, "active_room_member");
      if (invalidBaseline.kind === "active_room_member") {
        assert.equal(invalidBaseline.effectiveRuntimeModeCeiling, "approval-required");
        assert.isFalse(invalidBaseline.allowMcp);
        assert.deepEqual(invalidBaseline.allowedTools, []);
      }
      yield* sql`UPDATE rooms SET paused = 1 WHERE room_id = ${ROOM}`;
      const paused = yield* resolve("dispatch-thread:att-1");
      assert.equal(paused.kind, "tombstoned");

      yield* sql`UPDATE rooms SET paused = 0, route_generation = 2, metadata_version = metadata_version + 1 WHERE room_id = ${ROOM}`;
      const stale = yield* resolve("dispatch-thread:att-1");
      assert.equal(stale.kind, "tombstoned");

      const missing = yield* resolve("dispatch-thread:att-missing");
      assert.equal(missing.kind, "tombstoned");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("fences legacy room dispatch threads and explains the bind requirement", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* seedDispatchRoom({ projectBinding: "legacy" });
      const now = "2026-09-01T00:00:00.000Z";
      yield* sql`
        INSERT INTO room_dispatch_bindings (
          binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
          version, closed, state_json, created_at, updated_at
        ) VALUES ('b1', ${ROOM}, 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO room_dispatch_attempts (
          dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
          lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
          placement_status, cleanup_state, created_at, updated_at
        ) VALUES (
          'att-legacy', 'b1', ${ROOM}, NULL, 'A', 1, 'running', 1,
          'boot', 0, 1, '{"roomId":"room-1","routeGeneration":1,"instanceId":null,"threadId":"dispatch-thread:att-legacy"}',
          'proj-1', 'dispatch-thread:att-legacy', 'placed', 'none', ${now}, ${now}
        )
      `;
      const threadId = ThreadId.make("dispatch-thread:att-legacy");
      const resolution = yield* resolveThreadAccessOrUnmanaged(threadId);
      assert.equal(resolution.kind, "tombstoned");
      if (resolution.kind === "tombstoned") {
        assert.equal(resolution.reason, "legacy_room");
      }
      const policy = evaluateRoomThreadAccessPolicy({
        access: resolution,
        threadId,
        projectId: "proj-1" as never,
        managedMaxRuntimeMode: undefined,
        managedOrganization: undefined,
      });
      assert.equal(policy.kind, "denied");
      if (policy.kind === "denied") {
        assert.equal(policy.reason, "legacy_room");
        assert.include(policy.message, "not bound to a project");
      }
      yield* sql`UPDATE rooms SET project_binding = 'project' WHERE room_id = ${ROOM}`;
      const projectAccess = yield* resolve("dispatch-thread:att-legacy");
      assert.equal(projectAccess.kind, "active_room_member");
    }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "caps dispatch threads by host mode and fails closed when the host projection is missing or deleted",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* seedDispatchRoom({});
        const now = "2026-09-01T00:00:00.000Z";
        yield* sql`
        UPDATE rooms
        SET runtime_mode_ceiling = 'full-access', host_thread_id = 'thread:host-r4'
        WHERE room_id = ${ROOM}
      `;
        yield* sql`
        INSERT INTO room_dispatch_bindings (
          binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
          version, closed, state_json, created_at, updated_at
        ) VALUES ('b1', ${ROOM}, 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
      `;
        yield* sql`
        INSERT INTO room_dispatch_attempts (
          dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
          lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
          placement_status, cleanup_state, created_at, updated_at
        ) VALUES (
          'att-host', 'b1', ${ROOM}, NULL, 'A', 1, 'running', 1,
          NULL, 0, 1, 'null', 'proj-1', 'dispatch-thread:att-host', 'placed', 'none', ${now}, ${now}
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          'thread:host-r4', 'proj-1', 'host', 'claudeAgent', 'auto', 'default',
          ${now}, ${now}, '{}'
        )
      `;

        const hostAuto = yield* resolve("dispatch-thread:att-host");
        assert.equal(hostAuto.kind, "active_room_member");
        if (hostAuto.kind === "active_room_member") {
          assert.equal(hostAuto.hostThreadRuntimeMode, "auto");
          assert.equal(hostAuto.effectiveRuntimeModeCeiling, "auto");
          assert.equal(
            evaluateRoomThreadAccessPolicy({
              access: hostAuto,
              threadId: ThreadId.make("dispatch-thread:att-host"),
              projectId: "proj-1" as never,
              managedMaxRuntimeMode: undefined,
              managedOrganization: undefined,
            }).kind,
            "allowed",
          );
        }

        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${now} WHERE thread_id = 'thread:host-r4'`;
        const hostDeleted = yield* resolve("dispatch-thread:att-host");
        assert.equal(hostDeleted.kind, "active_room_member");
        if (hostDeleted.kind === "active_room_member") {
          assert.equal(hostDeleted.hostThreadRuntimeMode, "approval-required");
          assert.equal(hostDeleted.effectiveRuntimeModeCeiling, "approval-required");
        }

        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'thread:host-r4'`;
        const hostMissing = yield* resolve("dispatch-thread:att-host");
        assert.equal(hostMissing.kind, "active_room_member");
        if (hostMissing.kind === "active_room_member") {
          assert.equal(hostMissing.hostThreadRuntimeMode, "approval-required");
          assert.equal(hostMissing.effectiveRuntimeModeCeiling, "approval-required");
        }
      }).pipe(Effect.provide(layer)),
  );
});
