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

const insertStandaloneBot = (
  sql: SqlClient.SqlClient,
  input: {
    readonly botId: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly botStatus?: "active" | "deleted";
    readonly threadStatus?: "active" | "rotated";
  },
) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT OR IGNORE INTO bot_templates (
        template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
      ) VALUES ('tpl:mp', 'MP', 'mp', 'active', 1, '{"kind":"manual"}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)
    `;
    yield* sql`
      INSERT OR IGNORE INTO bot_template_versions (
        template_id, version, spec_json, content_hash, change_note, created_at
      ) VALUES ('tpl:mp', 1, '{}', 'mp-hash', NULL, '2026-01-01T00:00:00.000Z')
    `;
    const botStatus = input.botStatus ?? "active";
    yield* sql`
      INSERT INTO bots (
        bot_id, name, name_key, status, template_id, pinned_version,
        baseline_json, overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
      ) VALUES (
        ${input.botId}, ${input.botId}, ${input.botId}, ${botStatus}, 'tpl:mp', 1,
        '{}', '{}', ${input.threadId}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        ${botStatus === "deleted" ? "2026-01-01T00:00:00.000Z" : null}
      )
    `;
    yield* sql`
      INSERT INTO bot_threads (bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at)
      VALUES (
        ${input.botId}, ${input.threadId}, ${input.projectId}, 'mounted',
        ${input.threadStatus ?? "active"}, '2026-01-01T00:00:00.000Z',
        ${input.threadStatus === "rotated" ? "2026-01-01T00:00:00.000Z" : null}
      )
    `;
  });

const pendingValidation = {
  settings: {
    getSettings: Effect.succeed({ providerInstances: {}, projectSettingsOverrides: {} }),
  },
  providerRegistry: { getProviders: Effect.succeed([]) },
} as never;

const insertPending = (sql: SqlClient.SqlClient, threadId: string) => sql`
  INSERT INTO room_member_pending_model_sync (
    thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
  ) VALUES (
    ${threadId}, NULL, NULL, ${JSON.stringify(previous)}, ${JSON.stringify(next)},
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
  )
`;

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
  it.effect("skips standalone pending sync with a null project when validation is enabled", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertStandaloneBot(sql, {
        botId: "bot:mp-null-project",
        threadId: "thread:mp-null-project",
        projectId: null,
      });
      yield* insertPending(sql, "thread:mp-null-project");
      let dispatchCalls = 0;
      const threads = {
        getThreadRecords: () => Effect.die("must not read a null-project standalone row"),
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.die("must not dispatch a null-project standalone row");
        },
      } as never;
      yield* applyPendingThreadModelSelections({ threads, validation: pendingValidation });
      const remaining = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync
        WHERE thread_id = 'thread:mp-null-project'
      `;
      expect(remaining).toHaveLength(1);
      expect(dispatchCalls).toBe(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops rotated, deleted-bot, and orphaned F030 standalone pending rows", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertStandaloneBot(sql, {
        botId: "bot:mp-rotated",
        threadId: "thread:mp-rotated",
        projectId: null,
        threadStatus: "rotated",
      });
      yield* insertStandaloneBot(sql, {
        botId: "bot:mp-deleted",
        threadId: "thread:mp-deleted",
        projectId: "proj:mp",
        botStatus: "deleted",
        threadStatus: "active",
      });
      yield* insertPending(sql, "thread:mp-rotated");
      yield* insertPending(sql, "thread:mp-deleted");
      yield* insertPending(sql, "thread:f030:orphan");
      let dispatchCalls = 0;
      const threads = {
        getThreadRecords: () => Effect.die("must not read non-active standalone rows"),
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.die("must not dispatch non-active standalone rows");
        },
      } as never;
      yield* applyPendingThreadModelSelections({ threads, validation: pendingValidation });
      const remaining = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync
        WHERE thread_id IN ('thread:mp-rotated', 'thread:mp-deleted', 'thread:f030:orphan')
        ORDER BY thread_id ASC
      `;
      expect(remaining).toHaveLength(0);
      expect(dispatchCalls).toBe(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("keeps pending rows when standalone project lookup errors", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertPending(sql, "thread:mp-sql-error");
      yield* sql`DROP TABLE bot_threads`;
      let dispatchCalls = 0;
      const threads = {
        getThreadRecords: () => Effect.die("must not read when project lookup errors"),
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.die("must not dispatch when project lookup errors");
        },
      } as never;
      yield* applyPendingThreadModelSelections({ threads, validation: pendingValidation });
      const remaining = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync
        WHERE thread_id = 'thread:mp-sql-error'
      `;
      expect(remaining).toHaveLength(1);
      expect(dispatchCalls).toBe(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
