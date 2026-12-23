// 职责：验证 handoff 准备流程与 fork delta 摘要的内容保留和字节边界。
// 边界与依赖：调用真实 ContextHandoffService 与纯摘要函数，不依赖网络或 provider。
// 核心不变量：摘要保留关键项且在 UTF-8 字节上限内，不拆分 grapheme/代理对或残留孤立代理项。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@n9tools/contracts";
import { utf8ByteLength } from "@n9tools/shared/tokenEstimate";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as fc from "fast-check";

import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@n9tools/provider-core/server/IdAllocator";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const layerTest = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
  Layer.provide(NodeCrypto.layerSecureRandom),
);

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("drops older turns once a newer turn is truncated", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "older", text: "OLDER_TURN", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "truncated",
            text: `${"x".repeat(35_000)} final words`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(handoff.summaryText, "Assistant:\n... final words");
      assert.notInclude(handoff.summaryText, "OLDER_TURN");
    }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("retains a long reply within the configured token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:handoff"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        strategy: "full_thread_summary",
        items: [
          importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
          importedItem({ role: "assistant", id: "long-reply", text: replyText, ordinal: 2 }),
        ],
      });
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        ["Write a plan", replyText],
      );
      assert.equal(handoff.history?.omittedItems, 0);
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use n9_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:fork-of-missing"),
      title: "Fork of a missing thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getHandoffItems: () => Effect.succeed([]),
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null as never,
    activeAttemptId: null,
    status: "completed" as const,
    queuePosition: null,
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...importedItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:clear-fork"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
    createdAt: clearNow,
    updatedAt: clearNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getHandoffItems: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearAncestorId
          ? [clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1)]
          : sourceItems,
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
            }) as never,
      ),
  };
  const items = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    { thread: sourceThread, runs: sourceRuns, attempts: [] } as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => (item.type === "user_message" ? item.text : ""));
});

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        clearUserItem("new", clearSourceId, clear, "after clear", 2),
      ],
    );
    assert.deepEqual(texts, ["after clear"]);
  }),
);

describe("makeForkDeltaSummary", () => {
  const baseItem = (id: string, ordinal: number) => {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    return {
      id: TurnItemId.make(`turn-item:${id}`),
      threadId: ThreadId.make("thread:fork-delta"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
  };
  const messageItem = (
    id: string,
    ordinal: number,
    role: "user" | "assistant",
    text: string,
  ): OrchestrationV2TurnItem =>
    role === "user"
      ? {
          ...baseItem(id, ordinal),
          type: "user_message",
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
        }
      : {
          ...baseItem(id, ordinal),
          type: "assistant_message",
          messageId: MessageId.make(`message:${id}`),
          text,
          streaming: false,
        };

  it("keeps dynamic tool, subagent, and compaction summaries", () => {
    const summary = ContextHandoffService.makeForkDeltaSummary({
      sourceThreadId: ThreadId.make("thread:source"),
      targetThreadId: ThreadId.make("thread:target"),
      coveredRunOrdinals: { from: 1, to: 2 },
      deltaItems: [
        {
          ...baseItem("tool", 1),
          type: "dynamic_tool",
          toolName: "delegate_task",
          input: { target: "codex", prompt: "Review src/a.ts" },
          output: "done",
        },
        {
          ...baseItem("subagent", 2),
          type: "subagent",
          subagentId: NodeId.make("subagent:1"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          prompt: "Investigate failing test",
          result: "Root cause found",
        },
        {
          ...baseItem("compaction", 3),
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          summary: "Kept decisions and next steps",
        },
      ],
    });
    assert.include(summary, "- Tool: delegate_task:");
    assert.include(summary, "- Subagent: Investigate failing test -> Root cause found");
    assert.include(summary, "- Compaction: Kept decisions and next steps");
  });

  it("caps UTF-8 bytes without splitting graphemes or surrogate pairs", () => {
    const family = "👨‍👩‍👧‍👦";
    const summary = ContextHandoffService.makeForkDeltaSummary({
      sourceThreadId: ThreadId.make("thread:source"),
      targetThreadId: ThreadId.make("thread:target"),
      coveredRunOrdinals: { from: 1, to: 9 },
      deltaItems: [
        messageItem("huge", 1, "assistant", family.repeat(2_000)),
        messageItem("cjk", 2, "user", "中文测试".repeat(2_000)),
      ],
    });
    assert.isAtMost(utf8ByteLength(summary), ContextHandoffService.FORK_DELTA_SUMMARY_MAX_BYTES);
    assert.isTrue(summary.isWellFormed());
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment } of segmenter.segment(summary)) {
      if (segment.includes("👨")) assert.equal(segment, family);
    }
  });

  it("bounds every property-generated summary with mixed scripts and lone surrogates", () => {
    const join = (parts: ReadonlyArray<string>) => parts.join("");
    const ascii = fc.string({ unit: "grapheme-ascii", maxLength: 16 });
    const cjk = fc
      .array(fc.constantFrom(..."中文测试漢字かなカナ한글，。！？".split("")), { maxLength: 12 })
      .map(join);
    const emoji = fc.array(fc.constantFrom("😀", "🚀", "👨‍👩‍👧‍👦", "𠀀"), { maxLength: 8 }).map(join);
    const binary = fc.string({ unit: "binary", maxLength: 16 });
    const text = fc.oneof(
      { weight: 2, arbitrary: ascii },
      { weight: 2, arbitrary: cjk },
      { weight: 2, arbitrary: emoji },
      { weight: 2, arbitrary: binary },
    );
    const itemArb = fc
      .tuple(
        fc.constantFrom("user", "assistant", "tool", "subagent", "compaction"),
        text,
        fc.integer({ min: 1, max: 40 }),
      )
      .map(([kind, value, ordinal]): OrchestrationV2TurnItem => {
        if (kind === "tool") {
          return {
            ...baseItem(`tool-${ordinal}`, ordinal),
            type: "dynamic_tool",
            toolName: "delegate_task",
            input: value,
            output: value,
          };
        }
        if (kind === "subagent") {
          return {
            ...baseItem(`subagent-${ordinal}`, ordinal),
            type: "subagent",
            subagentId: NodeId.make(`subagent:${ordinal}`),
            origin: "app_owned",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: null,
            prompt: value,
            result: null,
          };
        }
        if (kind === "compaction") {
          return {
            ...baseItem(`compaction-${ordinal}`, ordinal),
            type: "compaction",
            driver: ProviderDriverKind.make("codex"),
            summary: value,
          };
        }
        return messageItem(`${kind}-${ordinal}`, ordinal, kind as "user" | "assistant", value);
      });
    fc.assert(
      fc.property(fc.array(itemArb, { maxLength: 24 }), (deltaItems) => {
        const summary = ContextHandoffService.makeForkDeltaSummary({
          sourceThreadId: ThreadId.make("thread:source"),
          targetThreadId: ThreadId.make("thread:target"),
          coveredRunOrdinals: { from: 1, to: 24 },
          deltaItems,
        });
        assert.isAtMost(
          utf8ByteLength(summary),
          ContextHandoffService.FORK_DELTA_SUMMARY_MAX_BYTES,
        );
        assert.equal(Buffer.byteLength(summary, "utf8"), utf8ByteLength(summary));
        assert.isTrue(summary.isWellFormed());
      }),
      { numRuns: 100 },
    );
  });
});
