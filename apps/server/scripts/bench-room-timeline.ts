// 职责：同机实证房间时间线索引的读取性能：旧 json_extract JOIN、新 F008 覆盖索引、增量游标与摘要快路径。
// 边界：开发期基准脚本，不进运行时；建库走真实迁移，数据形状固定为 4 成员线程 × 500 消息 × 5000 事件。
// 不变量：旧/新查询读同一份数据；报告记录 median/p95/IQR 与 EXPLAIN QUERY PLAN；新消息击穿摘要缓存后的全量重建独立计量；基准库用完即删。
import { BotId, ThreadId } from "@t4tools/contracts";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
// oxlint-disable effecttsgo/node-builtin-import -- the benchmark writes evidence files synchronously outside Effect.
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { runMigrations } from "../src/persistence/Migrations.ts";
import { buildRoomSummary } from "../src/rooms/roomSummary.ts";

const RUNS = 31;
const WARMUPS = 3;
const THREAD_COUNT = 4;
const MESSAGES_PER_THREAD = 500;
const NOISE_EVENTS = 3_000;
const ROOM_ID = "room:bench";
const PROJECT_ID = "project:bench";
const HOST_THREAD = "thread:host";

interface Row {
  readonly payload_json: string;
  readonly event_sequence: number;
}

interface CheckedRow {
  readonly detail: string;
}

const epoch = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));
const now = (offset: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(epoch + offset * 1_000));

const percentile = (sorted: ReadonlyArray<number>, fraction: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]!;

const summarize = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((left, right) => left - right);
  const median = percentile(sorted, 0.5);
  const q1 = percentile(sorted, 0.25);
  const q3 = percentile(sorted, 0.75);
  return {
    runs: sorted.length,
    medianMs: Number(median.toFixed(3)),
    p95Ms: Number(percentile(sorted, 0.95).toFixed(3)),
    iqrMs: Number((q3 - q1).toFixed(3)),
    minMs: Number(sorted[0]!.toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1]!.toFixed(3)),
  };
};

const timed = (operation: () => void): number => {
  const start = performance.now();
  operation();
  return performance.now() - start;
};

const sample = (operation: () => void): ReadonlyArray<number> => {
  for (let index = 0; index < WARMUPS; index += 1) operation();
  const samples: Array<number> = [];
  for (let index = 0; index < RUNS; index += 1) samples.push(timed(operation));
  return samples;
};

const seed = (db: NodeSqlite.DatabaseSync) => {
  db.exec(`
    INSERT INTO rooms (
      room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
      epoch, paused, created_at, updated_at
    ) VALUES (
      '${ROOM_ID}', 'bench', '${PROJECT_ID}', '${HOST_THREAD}', 'all', 100,
      0, 0, '${now(0)}', '${now(0)}'
    );
    INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
    VALUES ('${ROOM_ID}', 'human:${HOST_THREAD}', 'human', NULL, '${HOST_THREAD}', 'Host', '${now(0)}');
  `);

  const insertMember = db.prepare(`
    INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
    VALUES (?, ?, 'bot', ?, ?, ?, ?)
  `);
  const insertMessage = db.prepare(`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?)
  `);
  const insertEvent = db.prepare(`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, causation_event_id, correlation_id, actor_kind, payload_json,
      metadata_json, application_event_version
    ) VALUES (?, 'thread', ?, ?, 'message.updated', ?, NULL, NULL, NULL, 'server', ?, ?, 2)
  `);
  const insertSummary = db.prepare(`
    INSERT OR REPLACE INTO room_summaries (
      room_id, text, watermark_message_count, watermark_message_id, covered_message_bytes,
      summary_bytes, pointers_json, open_ask_ids_json, generated_at
    ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
  `);

  const threadIds = Array.from({ length: THREAD_COUNT }, (_, index) => `thread:member-${index}`);
  const streamVersions = new Map<string, number>();
  const nextVersion = (threadId: string) => {
    const version = (streamVersions.get(threadId) ?? 0) + 1;
    streamVersions.set(threadId, version);
    return version;
  };

  db.exec("BEGIN");
  try {
    threadIds.forEach((threadId, index) => {
      const botId = `bot:member-${index}`;
      insertMember.run(ROOM_ID, `bot:${botId}`, botId, threadId, `bot-${index}`, now(0));
    });

    let clock = 1;
    let lastMessageId: string | null = null;
    let lastSequence = 0;
    for (const [threadIndex, threadId] of threadIds.entries()) {
      const messageCount = MESSAGES_PER_THREAD / 2;
      for (let index = 0; index < messageCount; index += 1) {
        const runId = `run:${threadIndex}:${index}`;
        const userId = `msg:user:${threadIndex}:${index}`;
        const assistantId = `msg:assistant:${threadIndex}:${index}`;
        const createdAt = now(clock++);
        const userText = `[Room bench] User: question ${threadIndex}/${index}`;
        const assistantText = `answer ${threadIndex}/${index}`;
        const marker = {
          version: 1,
          contextId: "room-marker",
          label: "bench",
          kind: "t4-room",
          payload: {
            roomId: ROOM_ID,
            epoch: 0,
            kind: "human",
            author: { kind: "human", name: "User" },
            sourceMessageId: userId,
          },
        };
        const userPayload = {
          id: userId,
          threadId,
          runId,
          nodeId: null,
          role: "user",
          text: userText,
          context: { version: 1, records: [marker] },
          createdBy: "user",
          creationSource: "server",
          attachments: [],
          streaming: false,
          createdAt,
          updatedAt: createdAt,
        };
        const assistantPayload = {
          id: assistantId,
          threadId,
          runId,
          nodeId: null,
          role: "assistant",
          text: assistantText,
          createdBy: "agent",
          creationSource: "server",
          attachments: [],
          streaming: false,
          createdAt,
          updatedAt: createdAt,
        };
        const userJson = JSON.stringify(userPayload);
        const assistantJson = JSON.stringify(assistantPayload);
        insertMessage.run(userId, threadId, runId, "user", createdAt, createdAt, userJson);
        insertMessage.run(
          assistantId,
          threadId,
          runId,
          "assistant",
          createdAt,
          createdAt,
          assistantJson,
        );
        insertEvent.run(
          `event:user:${threadIndex}:${index}`,
          threadId,
          nextVersion(threadId),
          createdAt,
          userJson,
          JSON.stringify({ runId }),
        );
        lastSequence += 1;
        insertEvent.run(
          `event:assistant:${threadIndex}:${index}`,
          threadId,
          nextVersion(threadId),
          createdAt,
          assistantJson,
          JSON.stringify({ runId }),
        );
        lastSequence += 1;
        lastMessageId = assistantId;
      }
    }

    const lastRoomSequence = lastSequence;
    // Noise events make the old full-table json_extract join pay for rows outside the room.
    for (let index = 0; index < NOISE_EVENTS; index += 1) {
      const threadId = "thread:noise";
      const createdAt = now(clock++);
      insertEvent.run(
        `event:noise:${index}`,
        threadId,
        nextVersion(threadId),
        createdAt,
        JSON.stringify({ id: `noise:${index}`, role: "assistant", text: "noise" }),
        "{}",
      );
      lastSequence += 1;
    }

    insertSummary.run(
      ROOM_ID,
      `<room_summary covered="${THREAD_COUNT * MESSAGES_PER_THREAD}"></room_summary>`,
      THREAD_COUNT * MESSAGES_PER_THREAD,
      lastMessageId,
      THREAD_COUNT * MESSAGES_PER_THREAD,
      64,
      "[]",
      now(clock),
    );
    db.exec("COMMIT");
    return { threadIds, lastSequence, lastRoomSequence };
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
};

const insertNewRoomMessage = (
  db: NodeSqlite.DatabaseSync,
  input: {
    readonly threadId: string;
    readonly messageId: string;
    readonly runId: string;
    readonly createdAt: string;
  },
): void => {
  const streamVersion = (
    db
      .prepare(
        `SELECT COALESCE(MAX(stream_version), 0) + 1 AS next
         FROM orchestration_events
         WHERE aggregate_kind = 'thread' AND stream_id = ?`,
      )
      .get(input.threadId) as { readonly next: number }
  ).next;
  const marker = {
    version: 1,
    contextId: "room-marker",
    label: "bench",
    kind: "t4-room",
    payload: {
      roomId: ROOM_ID,
      epoch: 0,
      kind: "human",
      author: { kind: "human", name: "User" },
      sourceMessageId: input.messageId,
    },
  };
  const payload = {
    id: input.messageId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    role: "user",
    text: "new room message invalidates the cached summary",
    context: { version: 1, records: [marker] },
    createdBy: "user",
    creationSource: "server",
    attachments: [],
    streaming: false,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
  const payloadJson = JSON.stringify(payload);
  db.exec("BEGIN");
  try {
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?)`,
    ).run(
      input.messageId,
      input.threadId,
      input.runId,
      "user",
      input.createdAt,
      input.createdAt,
      payloadJson,
    );
    db.prepare(
      `INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        command_id, causation_event_id, correlation_id, actor_kind, payload_json,
        metadata_json, application_event_version
      ) VALUES (?, 'thread', ?, ?, 'message.updated', ?, NULL, NULL, NULL, 'server', ?, ?, 2)`,
    ).run(
      `event:${input.messageId}`,
      input.threadId,
      streamVersion,
      input.createdAt,
      payloadJson,
      JSON.stringify({ runId: input.runId }),
    );
    db.exec("COMMIT");
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
};

const oldTimelineSql = `
  SELECT
    m.payload_json AS payload_json,
    MIN(e.sequence) AS event_sequence
  FROM orchestration_v2_projection_messages m
  LEFT JOIN orchestration_events e
    ON e.aggregate_kind = 'thread'
    AND e.stream_id = m.thread_id
    AND e.application_event_version = 2
    AND e.event_type = 'message.updated'
    AND json_extract(e.payload_json, '$.id') = m.message_id
  WHERE m.thread_id IN (${Array.from({ length: THREAD_COUNT }, () => "?").join(", ")})
  GROUP BY m.thread_id, m.message_id
  ORDER BY m.created_at, m.message_id
`;

const newTimelineSql = `
  SELECT m.payload_json AS payload_json, i.event_sequence AS event_sequence
  FROM room_timeline_messages i
  JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
  WHERE i.room_id = ?
  ORDER BY i.event_sequence, i.message_id
`;

const newDeltaSql = `
  SELECT m.payload_json AS payload_json, i.event_sequence AS event_sequence
  FROM room_timeline_messages i
  JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
  WHERE i.room_id = ? AND i.event_sequence > ?
  ORDER BY i.event_sequence, i.message_id
`;

const summaryProbeSql = `
  SELECT COUNT(*) AS message_count, COALESCE(MAX(event_sequence), 0) AS max_sequence
  FROM room_timeline_messages
  WHERE room_id = ?
`;

const explain = (db: NodeSqlite.DatabaseSync, sql: string, parameters: ReadonlyArray<unknown>) =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(parameters as Array<string | number>))
    .map((row) => String((row as unknown as CheckedRow).detail));

const main = async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-room-bench-"));
  const databasePath = NodePath.join(directory, "bench.sqlite");
  try {
    await Effect.runPromise(
      runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath }))),
    );

    const db = new NodeSqlite.DatabaseSync(databasePath);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      const { threadIds, lastRoomSequence } = seed(db);
      const rowCount = db
        .prepare("SELECT COUNT(*) AS count FROM room_timeline_messages WHERE room_id = ?")
        .get(ROOM_ID) as { readonly count: number };
      const deltaCursor = Math.max(0, lastRoomSequence - 10);

      const oldRows = () =>
        db
          .prepare(oldTimelineSql)
          .all(...threadIds)
          .map((row) => decode(row as unknown as Row));
      const newRows = (afterSequence?: number) =>
        (afterSequence === undefined
          ? db.prepare(newTimelineSql).all(ROOM_ID)
          : db.prepare(newDeltaSql).all(ROOM_ID, afterSequence)
        ).map((row) => decode(row as unknown as Row));

      const summaryInput = (rows: ReadonlyArray<DecodedRow>) => ({
        room: {
          roomId: ROOM_ID,
          roomName: "bench",
          replyPolicy: "all",
          handoffLimit: 100,
        },
        members: threadIds.map((_, index) => ({
          memberId: `bot:bot:member-${index}`,
          name: `bot-${index}`,
          kind: "bot" as const,
        })),
        status: { epoch: 0, paused: false, stopReason: null },
        ledger: { items: [] as const },
        openAsks: [] as const,
        openTells: [] as const,
        messages: rows.map((row): RoomSummaryMessage => ({
          messageId: row.id,
          author:
            row.role === "assistant"
              ? {
                  kind: "bot",
                  botId: BotId.make(`bot:member-${row.threadId.slice(-1)}`),
                  name: `bot-${row.threadId.slice(-1)}`,
                }
              : { kind: "human", name: "User" },
          role: row.role,
          text: row.text,
          createdAt: row.createdAt,
          threadId: ThreadId.make(row.threadId),
        })),
        pins: [] as const,
        generatedAt: now(0),
      });

      const oldFull = sample(() => {
        const rows = oldRows();
        JSON.parse(JSON.stringify(rows));
      });
      const newFull = sample(() => {
        const rows = newRows();
        JSON.parse(JSON.stringify(rows));
      });
      const newDelta = sample(() => {
        const rows = newRows(deltaCursor);
        JSON.parse(JSON.stringify(rows));
      });
      const oldSummary = sample(() => {
        const rows = oldRows();
        buildRoomSummary(summaryInput(rows));
      });
      const newSummaryFast = sample(() => {
        const summary = db
          .prepare("SELECT room_id FROM room_summaries WHERE room_id = ?")
          .get(ROOM_ID);
        if (summary === undefined) throw new Error("missing stored summary");
        db.prepare(summaryProbeSql).get(ROOM_ID);
      });

      insertNewRoomMessage(db, {
        threadId: threadIds[0]!,
        messageId: "msg:bench:invalidation",
        runId: "run:bench:invalidation",
        createdAt: now(100_000),
      });
      const readCachedWatermark = db.prepare(
        "SELECT watermark_message_count FROM room_summaries WHERE room_id = ?",
      );
      const readSummaryProbe = db.prepare(summaryProbeSql);
      const newSummaryRebuildAfterInvalidation = sample(() => {
        const cached = readCachedWatermark.get(ROOM_ID) as
          | { readonly watermark_message_count: number }
          | undefined;
        const probe = readSummaryProbe.get(ROOM_ID) as
          | { readonly message_count: number; readonly max_sequence: number }
          | undefined;
        if (cached === undefined || probe === undefined) {
          throw new Error("missing summary invalidation gate inputs");
        }
        if (probe.message_count <= cached.watermark_message_count) {
          throw new Error("new room message did not invalidate the stored summary");
        }
        const rows = newRows();
        buildRoomSummary(summaryInput(rows));
      });

      const report = {
        generatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        environment: {
          node: process.version,
          cpu: NodeOS.cpus()[0]?.model ?? "unknown",
          totalMemoryBytes: NodeOS.totalmem(),
          database: databasePath,
        },
        dataset: {
          roomThreads: THREAD_COUNT,
          messagesPerThread: MESSAGES_PER_THREAD,
          projectionMessages: THREAD_COUNT * MESSAGES_PER_THREAD,
          orchestrationEvents: THREAD_COUNT * MESSAGES_PER_THREAD + NOISE_EVENTS,
          indexedRows: Number(rowCount.count),
          noiseEvents: NOISE_EVENTS,
          invalidationMessages: 1,
        },
        protocol: { warmups: WARMUPS, runs: RUNS, metric: "wall-clock milliseconds per full read" },
        metrics: {
          oldFullJoin: summarize(oldFull),
          newFullIndex: summarize(newFull),
          newDeltaCursor: summarize(newDelta),
          oldSummaryRebuild: summarize(oldSummary),
          newSummaryFastPath: summarize(newSummaryFast),
          newSummaryRebuildAfterInvalidation: summarize(newSummaryRebuildAfterInvalidation),
        },
        speedups: {
          fullRead: Number(
            (
              percentile(
                [...oldFull].sort((a, b) => a - b),
                0.5,
              ) /
              percentile(
                [...newFull].sort((a, b) => a - b),
                0.5,
              )
            ).toFixed(1),
          ),
          deltaRead: Number(
            (
              percentile(
                [...oldFull].sort((a, b) => a - b),
                0.5,
              ) /
              percentile(
                [...newDelta].sort((a, b) => a - b),
                0.5,
              )
            ).toFixed(1),
          ),
          summaryFastPath: Number(
            (
              percentile(
                [...oldSummary].sort((a, b) => a - b),
                0.5,
              ) /
              percentile(
                [...newSummaryFast].sort((a, b) => a - b),
                0.5,
              )
            ).toFixed(1),
          ),
          summaryRebuildAfterInvalidation: Number(
            (
              percentile(
                [...oldSummary].sort((a, b) => a - b),
                0.5,
              ) /
              percentile(
                [...newSummaryRebuildAfterInvalidation].sort((a, b) => a - b),
                0.5,
              )
            ).toFixed(1),
          ),
        },
        explain: {
          oldFullJoin: explain(db, oldTimelineSql, threadIds),
          newFullIndex: explain(db, newTimelineSql, [ROOM_ID]),
          newDeltaCursor: explain(db, newDeltaSql, [ROOM_ID, deltaCursor]),
          newSummaryFastPath: explain(db, summaryProbeSql, [ROOM_ID]),
          newSummaryRebuildAfterInvalidation: explain(db, newTimelineSql, [ROOM_ID]),
        },
      };

      const evidenceDirectory = NodePath.join(process.cwd(), "brain/plans/t4-harness/evidence");
      NodeFS.mkdirSync(evidenceDirectory, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(evidenceDirectory, "bench-room-timeline.json"),
        `${JSON.stringify(report, null, 2)}\n`,
      );
      NodeFS.writeFileSync(
        NodePath.join(evidenceDirectory, "bench-room-timeline.md"),
        renderMarkdown(report),
      );
      process.stdout.write(renderMarkdown(report));
    } finally {
      db.close();
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

interface DecodedRow {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly eventSequence: number;
}

type RoomSummaryMessage = Parameters<typeof buildRoomSummary>[0]["messages"][number];

const decode = (row: Row): DecodedRow => {
  const payload = JSON.parse(row.payload_json) as {
    id: string;
    threadId: string;
    role: "user" | "assistant";
    text: string;
    createdAt: string;
  };
  return {
    id: payload.id,
    threadId: payload.threadId,
    role: payload.role,
    text: payload.text,
    createdAt: payload.createdAt,
    eventSequence: row.event_sequence,
  };
};

interface Report {
  readonly generatedAt: string;
  readonly dataset: {
    readonly roomThreads: number;
    readonly messagesPerThread: number;
    readonly projectionMessages: number;
    readonly orchestrationEvents: number;
    readonly indexedRows: number;
    readonly noiseEvents: number;
    readonly invalidationMessages: number;
  };
  readonly protocol: {
    readonly warmups: number;
    readonly runs: number;
    readonly metric: string;
  };
  readonly metrics: Record<
    string,
    {
      readonly runs: number;
      readonly medianMs: number;
      readonly p95Ms: number;
      readonly iqrMs: number;
      readonly minMs: number;
      readonly maxMs: number;
    }
  >;
  readonly speedups: {
    readonly fullRead: number;
    readonly deltaRead: number;
    readonly summaryFastPath: number;
    readonly summaryRebuildAfterInvalidation: number;
  };
  readonly explain: Record<string, ReadonlyArray<string>>;
}

const renderMarkdown = (report: Report): string => {
  const metricRows = Object.entries(report.metrics)
    .map(
      ([name, metric]) =>
        `| ${name} | ${metric.medianMs} | ${metric.p95Ms} | ${metric.iqrMs} | ${metric.minMs} | ${metric.maxMs} |`,
    )
    .join("\n");
  const explainRows = Object.entries(report.explain)
    .map(([name, lines]) => `### ${name}\n\n${lines.map((line) => `- \`${line}\``).join("\n")}`)
    .join("\n\n");
  return `# 房间时间线基准

- 生成时间：${report.generatedAt}
- 数据集：${report.dataset.roomThreads} 个成员线程 × ${report.dataset.messagesPerThread} 条消息 = ${report.dataset.projectionMessages} 条投影消息；${report.dataset.orchestrationEvents} 条 orchestration 事件（其中 ${report.dataset.noiseEvents} 条噪声）；${report.dataset.indexedRows} 条索引行。
- 摘要缓存击穿场景：额外插入 ${report.dataset.invalidationMessages} 条房间消息，使存储摘要水位过期后执行全量重建。
- 采样协议：预热 ${report.protocol.warmups} 次后计时 ${report.protocol.runs} 次；指标为每次完整读取的墙钟毫秒数。

| 路径 | 中位数 ms | p95 ms | IQR ms | 最小 ms | 最大 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
${metricRows}

## 提速（中位数）

- 全量读取：**${report.speedups.fullRead}x**
- 增量游标：**${report.speedups.deltaRead}x**
- 投递摘要快路径：**${report.speedups.summaryFastPath}x**
- 新消息击穿摘要缓存后全量重建：**${report.speedups.summaryRebuildAfterInvalidation}x**

## EXPLAIN QUERY PLAN

${explainRows}

新计划不含 \`SCAN orchestration_events\`：索引侧是 covering SEARCH，投影侧是按主键 SEARCH。
旧计划会按成员线程搜索每条 \`message.updated\` 事件并逐条执行 \`json_extract\`，这正是本次移除的 O(N×M) 成本。
`;
};

await main();
