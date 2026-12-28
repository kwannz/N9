/**
 * 职责：把触发地址的标识换成人能认的名字和现用地址，供撤销前的确认框与撤销后的清单使用。
 * 边界：只读；换地址本身在 persistence/TriggerAddresses，由撤销事务完成。
 * 不变量：只列现在仍在用的触发器；返回值含可用地址，只能交给能管理访问权限的会话。
 */
import type {
  AuthChangedTriggerAddress,
  AuthSessionId,
  AuthTriggerAddressesOnRevokeInput,
  AuthTriggerAddressName,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as TriggerAddresses from "../persistence/TriggerAddresses.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "../workflows/Workflows.ts";

interface TriggerAddress {
  readonly path: string;
  readonly url: string | null;
}

/** Every trigger in use here, by its kind and id. */
const triggersInUse = Effect.gen(function* () {
  const workflows = yield* Workflows.Workflows;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  // With workflows turned off there are none.
  const hooks = yield* workflows.hooks.pipe(Effect.orElseSucceed(() => []));
  const { tasks } = yield* scheduledTasks.list();
  return new Map<string, Omit<AuthTriggerAddressName, "kind" | "id"> & TriggerAddress>([
    ...hooks.map(
      ({ workflow, name, path }) =>
        [
          `workflow:${Workflows.hookId(workflow, name)}`,
          { name: `${workflow} · ${name}`, path, url: null },
        ] as const,
    ),
    ...tasks.flatMap(({ id, title, webhook }) =>
      webhook === undefined
        ? []
        : [[`scheduledTask:${id}`, { name: title, path: webhook.path, url: webhook.url }] as const],
    ),
  ]);
});

/** What a revocation would change. Revoking a session takes the others of its device with it. */
export const changesOnRevoke = Effect.fn("triggerAddressNotices.changesOnRevoke")(function* (
  { sessionId, proofKeyThumbprint }: AuthTriggerAddressesOnRevokeInput,
  current: AuthSessionId,
) {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* sql<{ readonly id: string }>`
    SELECT session_id AS id FROM auth_sessions
    WHERE revoked_at IS NULL
      AND ${
        proofKeyThumbprint !== undefined
          ? sql`proof_key_thumbprint = ${proofKeyThumbprint}`
          : sessionId === undefined
            ? sql`session_id <> ${current}`
            : sql`(session_id = ${sessionId} OR proof_key_thumbprint = (
                SELECT proof_key_thumbprint FROM auth_sessions WHERE session_id = ${sessionId}
              ))`
      }
  `;
  const readable = yield* TriggerAddresses.readableBy(sessions.map(({ id }) => id));
  if (readable.length === 0) return [];
  const inUse = yield* triggersInUse;
  return readable.flatMap(({ kind, id }): ReadonlyArray<AuthTriggerAddressName> => {
    const trigger = inUse.get(`${kind}:${id}`);
    return trigger === undefined ? [] : [{ kind, id, name: trigger.name }];
  });
});

export const changed = Effect.gen(function* () {
  const changes = yield* TriggerAddresses.changed;
  if (changes.length === 0) return [];
  const inUse = yield* triggersInUse;
  return changes.flatMap((change): ReadonlyArray<AuthChangedTriggerAddress> => {
    const trigger = inUse.get(`${change.kind}:${change.id}`);
    return trigger === undefined ? [] : [{ ...change, ...trigger }];
  });
}).pipe(Effect.withSpan("triggerAddressNotices.changed"));
