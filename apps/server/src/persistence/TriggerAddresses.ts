/**
 * 职责：判定一个外部会话能读到哪些触发地址（工作流钩子、计划任务），并在撤销它时换掉这些地址。
 * 边界：只读写 workflow_hooks、scheduled_tasks、trigger_address_changes；由 AuthSessions 在撤销事务里调用。
 * 不变量：撤销与换地址同成同败；读不到的地址不动；换过的都留记录，记录里不含地址本身。
 */
import {
  AuthAccessWriteScope,
  type AuthChangedTriggerAddress,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
} from "@n9tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export type TriggerKind = AuthChangedTriggerAddress["kind"];
export type ChangeReason = AuthChangedTriggerAddress["reason"];

/**
 * A paired device that acts as the user here reads every address, itself or through an agent. An
 * outside client reads hooks at full access, and a task's address only when its link made the task,
 * also one a person here has since `adopted`. Scopes that cannot be read count as enough.
 */
export const readableBy = Effect.fnUntraced(function* (sessionIds: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient;
  const holds = (scopes: ReadonlyArray<string>) => sql`
    CASE WHEN json_valid(scopes)
      THEN EXISTS (SELECT 1 FROM json_each(scopes) WHERE ${sql.in("value", scopes)})
      ELSE 1 END
  `;
  const sessions = yield* sql<{
    readonly label: string | null;
    readonly device: number;
    readonly reads: number;
  }>`
    SELECT
      COALESCE(client_label, client_os || ' · ' || client_browser, client_os, client_browser) AS label,
      subject <> 'mcp-client' AS device,
      CASE WHEN subject <> 'mcp-client'
        THEN ${holds([AuthOrchestrationOperateScope, AuthTerminalOperateScope, AuthAccessWriteScope])}
        ELSE ${holds([AuthSettingsWriteScope])} END AS reads
    FROM auth_sessions WHERE ${sql.in("session_id", sessionIds)}
    ORDER BY issued_at, session_id
  `;
  const device = sessions.find((session) => session.device === 1 && session.reads === 1);
  const reader = device ?? sessions.find((session) => session.reads === 1);
  const hooks =
    reader === undefined
      ? []
      : yield* sql<{ readonly id: string }>`SELECT hook_id AS id FROM workflow_hooks`;
  const tasks = yield* sql<{ readonly id: string; readonly label: string | null }>`
    SELECT id, json_extract(origin, '$.label') AS label
    FROM (
      SELECT task_id AS id,
        CASE WHEN json_valid(link_origin_json) THEN link_origin_json END AS origin
      FROM scheduled_tasks WHERE webhook_token IS NOT NULL
    )
    WHERE ${device === undefined ? 0 : 1} = 1 OR json_extract(origin, '$.sessionId') IN (
      SELECT session_id FROM auth_sessions WHERE ${sql.in("session_id", sessionIds)}
    )
  `;
  return [
    ...hooks.map(({ id }) => ({ kind: "workflow" as const, id, label: reader!.label })),
    ...tasks.map(({ id, label }) => ({
      kind: "scheduledTask" as const,
      id,
      label: device === undefined ? label : device.label,
    })),
  ];
});

/**
 * Run inside the transaction that revokes `ended`, so neither can be stored without the other.
 * What `successor` can read itself stays: it proved with the old session's own credential that it
 * is the same client, and ending it later changes the address then.
 */
export const replaceReadableBy = Effect.fnUntraced(function* (input: {
  readonly ended: ReadonlyArray<string>;
  readonly successor?: string;
  readonly at: string;
  readonly reason: ChangeReason;
  readonly random: SecureRandom.SecureRandom["Service"];
}) {
  if (input.ended.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const kept = new Set(
    input.successor === undefined
      ? []
      : (yield* readableBy([input.successor])).map(({ kind, id }) => `${kind}:${id}`),
  );
  for (const { kind, id, label } of yield* readableBy(input.ended)) {
    if (kept.has(`${kind}:${id}`)) continue;
    const token = Buffer.from(yield* input.random.randomBytes(32)).toString("base64url");
    yield* kind === "workflow"
      ? sql`UPDATE workflow_hooks SET token = ${token} WHERE hook_id = ${id}`
      : sql`UPDATE scheduled_tasks SET webhook_token = ${token} WHERE task_id = ${id}`;
    yield* sql`
      INSERT INTO trigger_address_changes (kind, id, client_label, reason, changed_at)
      VALUES (${kind}, ${id}, ${label}, ${input.reason}, ${input.at})
      ON CONFLICT (kind, id) DO UPDATE SET
        client_label = excluded.client_label,
        reason = excluded.reason,
        changed_at = excluded.changed_at
    `;
  }
});

/** What revocations changed and nobody here has marked as dealt with, newest first. */
export const changed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly kind: TriggerKind;
    readonly id: string;
    readonly clientLabel: string | null;
    readonly reason: ChangeReason;
    readonly changedAt: string;
  }>`
    SELECT kind, id, client_label AS "clientLabel", reason, changed_at AS "changedAt"
    FROM trigger_address_changes ORDER BY changed_at DESC, kind, id
  `;
});

/** `changedAt` keeps a change that came after the one a person saw. */
export const dismissChanged = Effect.fnUntraced(function* (change: {
  readonly kind: TriggerKind;
  readonly id: string;
  readonly changedAt: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    DELETE FROM trigger_address_changes
    WHERE kind = ${change.kind} AND id = ${change.id} AND changed_at = ${change.changedAt}
  `;
});
