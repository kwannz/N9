// 职责：每一轮开跑时，把 Bot 成员线程的运行模式压到该 Bot 当前的上限以内，不论这一轮由谁触发。
// 边界：只包在 RuntimePolicyV2 外面读 bots 与房间成员表；不改线程、不派发命令，线程自身的模式由 RoomService 下调。
// 不变量：结果只会更严、不会更宽；读不到上限就让这一轮失败，绝不按线程原来的模式放行；
//         成员线程分叉出的线程和它启动的子代理同样受限；与 Bot 无关的线程原样通过。
import { isRuntimeModeAbove, type RuntimeMode, type ThreadId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { RuntimePolicyResolveError, RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";

/** The bots whose member thread this is, or whose member thread it was forked or delegated from. */
export const botIdsAboveThread = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql`
  WITH RECURSIVE line(thread_id) AS (
    SELECT ${threadId}
    UNION
    SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
    FROM line JOIN orchestration_v2_projection_threads t ON t.thread_id = line.thread_id
    WHERE json_valid(t.payload_json)
  )
  SELECT m.bot_id FROM line JOIN room_members m ON m.thread_id = line.thread_id
  WHERE m.bot_id IS NOT NULL
  UNION
  SELECT m.bot_id FROM line
  JOIN room_member_threads t ON t.thread_id = line.thread_id
  JOIN room_members m ON m.room_id = t.room_id AND m.member_id = t.member_id
  WHERE m.bot_id IS NOT NULL
`;

export const layerWithinBotLimit = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const sql = yield* SqlClient.SqlClient;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinBotLimit")(function* (input) {
        const rows = yield* sql<{ readonly runtime_mode_limit: RuntimeMode }>`
          SELECT runtime_mode_limit FROM bots
          WHERE bot_id IN (${botIdsAboveThread(sql, input.thread.id)})
        `.pipe(
          Effect.mapError(
            (cause) =>
              new RuntimePolicyResolveError({
                projectId: input.thread.projectId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
        );
        const runtimeMode = rows.reduce(
          (mode, { runtime_mode_limit: limit }) => (isRuntimeModeAbove(mode, limit) ? limit : mode),
          input.thread.runtimeMode,
        );
        return yield* base.resolve(
          runtimeMode === input.thread.runtimeMode
            ? input
            : { ...input, thread: { ...input.thread, runtimeMode } },
        );
      }),
    });
  }),
);
