import * as NodeUtil from "node:util";

import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  applyPendingThreadModelSelections,
  dispatchThreadModelSelectionUpdates,
  threadModelUpdate,
} from "./modelPropagation.ts";

const threadId = ThreadId.make("thread:propagation");
const previous = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const next = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" };

const captureLogs = () => {
  const entries: Array<string> = [];
  const logger = Logger.make(({ message }) => {
    entries.push(NodeUtil.inspect(message, { depth: null, breakLength: Infinity }));
  });
  return { entries, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("modelPropagation", () => {
  it.effect("resolves custom-instance aliases through the provider driver", () =>
    Effect.sync(() => {
      const instanceId = ProviderInstanceId.make("codex_work");
      const provider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        installed: true,
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      } as never;
      expect(
        threadModelUpdate(
          threadId,
          { instanceId, model: "5.4" },
          { instanceId, model: "gpt-5.4" },
          { providers: [provider] },
        ),
      ).toBeNull();
    }),
  );

  it.effect("logs getThreadRecords failures and continues", () =>
    Effect.gen(function* () {
      const { entries, layer } = captureLogs();
      const threads = {
        getThreadRecords: () => Effect.die("read failed"),
        dispatch: () => Effect.die("dispatch must not run after a read failure"),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      yield* dispatchThreadModelSelectionUpdates({
        threads,
        updates: [{ threadId, previous, next }],
      }).pipe(Effect.provide(layer));
      expect(entries.some((entry) => entry.includes("failed to read thread records"))).toBe(true);
    }),
  );

  it.effect("logs dispatch failures and continues", () =>
    Effect.gen(function* () {
      const { entries, layer } = captureLogs();
      let dispatchCalls = 0;
      const threads = {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { deletedAt: null, modelSelection: previous },
          }),
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.die("write failed");
        },
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      yield* dispatchThreadModelSelectionUpdates({
        threads,
        updates: [{ threadId, previous, next }],
      }).pipe(Effect.provide(layer));
      expect(dispatchCalls).toBe(1);
      expect(entries.some((entry) => entry.includes("failed to sync thread model selection"))).toBe(
        true,
      );
    }),
  );
  it.effect("drops pending model sync rows whose thread projection is gone", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      let dispatchCalls = 0;
      const threads = {
        getThreadRecords: () =>
          Effect.fail({
            _tag: "OrchestratorProjectionError",
            threadId,
            message: `No orchestration projection exists for thread ${threadId}.`,
            cause: {
              _tag: "ProjectionStoreThreadNotFoundError",
              threadId,
              message: `No orchestration projection exists for thread ${threadId}.`,
            },
          } as never),
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.die("dispatch must not run for a gone thread");
        },
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      yield* sql`
        INSERT INTO room_member_pending_model_sync (
          thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
        ) VALUES (
          ${String(threadId)}, NULL, NULL, ${JSON.stringify(previous)}, ${JSON.stringify(next)},
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* applyPendingThreadModelSelections({ threads });
      const remaining = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync WHERE thread_id = ${String(threadId)}
      `;
      expect(remaining).toEqual([]);
      expect(dispatchCalls).toBe(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
