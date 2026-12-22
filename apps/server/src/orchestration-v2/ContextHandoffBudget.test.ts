// 职责：验证 handoff 预算计算、历史选择与摘要/历史渲染的预算上界。
// 边界与依赖：测试纯 handoffBudget 模块与上下文交付选择，不调用真实模型。
// 核心不变量：预算单位一致、字节/估算 token 上界成立，ASCII/CJK/emoji/混合文本均不越界。

import type * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";
import {
  compactHandoffItem,
  compactHandoffReference,
  contextUsageForHandoff,
  DEFAULT_HANDOFF_TOKEN_CAP,
  estimateTextTokens,
  handoffBudget,
  handoffByteCap,
  handoffCoverage,
  historyCost,
  historyResponseItems,
  limitCommandOutput,
  renderHistory,
  selectHistory,
  historicalMessage,
} from "@n9tools/provider-core/server/handoffBudget";
import { estimateTokens } from "@n9tools/shared/tokenEstimate";
import { projectContextHandoffForWire } from "./WireProjection.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHandoff = Schema.decodeUnknownSync(OrchestrationV2ContextHandoff);

const now = DateTime.makeUnsafe("2026-09-17T00:00:00Z");
const threadId = ThreadId.make("thread:handoff");
const providerThread: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:target"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    strength: "strong",
    nativeId: "native:target",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};
const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage => ({
  itemId: TurnItemId.make(id),
  role,
  text,
  threadId,
  runId: RunId.make("run:source"),
  providerThreadId: ProviderThreadId.make("provider-thread:source"),
  status: "interrupted",
  kind: role === "user" ? "user_message" : "assistant_message",
});
const messages = [
  message("item:one", "user", "Preserve every line.\n\n  And this indentation.\n"),
  message("item:two", "assistant", "Partial work: 日本語 🧪 مرحبا\n" + "x".repeat(600)),
];
const handoff: OrchestrationV2ContextHandoff = {
  id: ContextHandoffId.make("handoff:one"),
  threadId,
  targetRunId: RunId.make("run:target"),
  fromProviderThreadIds: [],
  toProviderThreadId: providerThread.id,
  coveredRunOrdinals: { from: 1, to: 2 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "",
  history: {
    messages,
    coverage: "Historical context; retrieve thread:handoff with n9_thread_read.",
    omittedItems: 0,
  },
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
};

describe("handoff budget", () => {
  it("keeps old preview handoffs readable and delivery history off the wire", () => {
    const projected = projectContextHandoffForWire({
      ...handoff,
      summaryText: "private transcript and command output",
      delivery: {
        nativeThreadId: "native:target",
        status: "injected",
        itemIds: [messages[0]!.itemId],
      },
    });
    assert.equal(projected.summaryText, "");
    assert.isUndefined(projected.history);
    assert.deepEqual(projected.delivery, {
      nativeThreadId: "native:target",
      status: "injected",
      itemIds: [],
    });
    assert.equal(decodeHandoff(projected).id, handoff.id);
    assert.deepEqual(handoff.history?.messages, messages);
  });
  it("carries command outcomes as attributed activity and excludes reasoning", () => {
    const base = {
      id: TurnItemId.make("item:command"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const command = historicalMessage({
      ...base,
      type: "command_execution",
      input: "vp test",
      output: "Failure near the end: " + "界".repeat(300),
      exitCode: 1,
    });
    assert.equal(command?.role, "assistant");
    assert.equal(command?.kind, "command_execution");
    assert.include(command!.text, "Exit code: 1");
    assert.include(command!.text, "界".repeat(300));
    assert.equal(
      historicalMessage({
        ...base,
        type: "file_change",
        fileName: "src/a.ts",
        changes: [
          { operation: "update", path: "src/a.ts" },
          { operation: "add", path: "src/b.ts" },
          { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
        ],
      })?.text,
      "File change: src/a.ts, src/b.ts, src/new.ts",
    );
    assert.equal(
      historicalMessage({ ...base, type: "file_change", fileName: "src/a.ts", changes: [] })?.text,
      "File change: src/a.ts",
    );
    assert.isNull(
      historicalMessage({
        ...base,
        type: "reasoning",
        text: "private reasoning",
        streaming: false,
      }),
    );
    assert.equal(historyResponseItems([command!], "Activity")[1]?.type, "message");
    const dynamicTool = historicalMessage({
      ...base,
      type: "dynamic_tool",
      toolName: "delegate_task",
      input: { prompt: "Review this" },
      output: { result: "LGTM" },
    });
    assert.include(dynamicTool?.text ?? "", "Dynamic tool: delegate_task");
    assert.include(dynamicTool?.text ?? "", "LGTM");
    const subagent = historicalMessage({
      ...base,
      type: "subagent",
      subagentId: NodeId.make("subagent:1"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "Investigate failure",
      result: "Found it",
    });
    assert.include(subagent?.text ?? "", "Investigate failure");
    assert.include(subagent?.text ?? "", "Found it");
    const compaction = historicalMessage({
      ...base,
      type: "compaction",
      driver: ProviderDriverKind.make("codex"),
      summary: "Kept key decisions",
    });
    assert.include(compaction?.text ?? "", "Kept key decisions");
  });

  it("renders the same handoff text from compacted items", () => {
    const base = {
      id: TurnItemId.make("item:compacted"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    // Lengths cluster on the 2,000 character limits, where a surrogate pair can straddle the cut.
    const text = fc
      .tuple(
        fc.constantFrom("a", "🧪", "x🧪", "\ud83e", "\udde8"),
        fc.oneof(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 1_990, max: 2_010 })),
        fc.string({ maxLength: 4 }),
      )
      .map(([unit, length, tail]) => unit.repeat(length).slice(0, length) + tail);
    const toolValue = fc.oneof(
      text,
      fc.record({ text }),
      fc.constantFrom(null, 0, false, undefined),
    );
    const item = fc.oneof(
      text.map((output) => ({
        ...base,
        type: "command_execution" as const,
        input: "vp test",
        output,
      })),
      fc.record({ input: toolValue, output: toolValue }).map((values) => ({
        ...base,
        type: "dynamic_tool" as const,
        toolName: "delegate_task",
        ...values,
      })),
      fc.record({ prompt: text, result: fc.option(text), progress: text }).map((values) => ({
        ...base,
        type: "subagent" as const,
        subagentId: NodeId.make("subagent:compacted"),
        origin: "app_owned" as const,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: null,
        ...values,
      })),
      fc.record({ snippet: text, title: text }).map((result) => ({
        ...base,
        type: "web_search" as const,
        results: [{ ...result, url: "https://example.com/docs" }],
      })),
      fc.record({ pattern: text, preview: text }).map(({ pattern, preview }) => ({
        ...base,
        type: "file_search" as const,
        pattern,
        results: [{ fileName: "src/a.ts", preview }],
      })),
      text.map((diffStr) => ({
        ...base,
        type: "file_change" as const,
        fileName: "src/a.ts",
        diffStr,
      })),
    );
    let compacted = 0;
    fc.assert(
      fc.property(item, (source) => {
        const kept = compactHandoffItem(source);
        assert.deepEqual(
          historicalMessage(limitCommandOutput(kept)),
          historicalMessage(limitCommandOutput(source)),
        );
        if (JSON.stringify(kept).length < JSON.stringify(source).length) compacted += 1;
      }),
      { numRuns: 1_000, seed: 59133 },
    );
    assert.isAbove(compacted, 0);
    const large = compactHandoffItem({
      ...base,
      type: "dynamic_tool",
      toolName: "delegate_task",
      input: { prompt: "p".repeat(1_000_000) },
      output: "o".repeat(1_000_000),
    });
    assert.isBelow(JSON.stringify(large).length, 6_000);
  });

  it("keeps the newest real outcome ahead of later tool references", () => {
    const base = {
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const read = {
      ...base,
      id: TurnItemId.make("item:read"),
      type: "dynamic_tool" as const,
      toolName: "Read",
      input: { file_path: "src/a.ts" },
      output: "z".repeat(1_500),
    };
    const search = historicalMessage({
      ...base,
      id: TurnItemId.make("item:search"),
      type: "web_search",
    })!;
    assert.equal(search.text, "Web search: unknown (results not included)");
    const command = historicalMessage({
      ...base,
      id: TurnItemId.make("item:command"),
      type: "command_execution",
      input: "vp test",
      output: "ok\n".repeat(330),
      exitCode: 0,
    })!;
    const select = (tool: OrchestrationV2HistoricalMessage) =>
      selectHistory({
        messages: [
          message("item:u1", "user", "Run the tests."),
          message("item:a0", "assistant", "a".repeat(3_200)),
          command,
          tool,
          search,
          message("item:a1", "assistant", "Tests pass."),
        ],
        coverage: "thread:handoff runs 1-2",
        budget: 5_000,
      }).messages.map((entry) => entry.itemId);

    assert.include(select(historicalMessage(compactHandoffReference(read))!), command.itemId);
    // A tool row that carries its result is itself the newest outcome.
    const withResult = historicalMessage(compactHandoffItem(read))!;
    assert.include(withResult.text, read.output);
    assert.include(select(withResult), read.id);
  });

  it("never lets tool references displace results or hide the IDs of omitted conversation", () => {
    const row = (id: string, kind: OrchestrationV2HistoricalMessage["kind"], text: string) => ({
      ...message(id, "assistant", text),
      kind,
    });
    const reference = fc.constantFrom(
      row("item:ref", "dynamic_tool", "Tool call: Read (arguments and result not included)"),
      row("item:ref", "web_search", "Web search: https://example.com (results not included)"),
      row("item:ref", "file_search", "File search: TODO (results not included)"),
    );
    const priorIds = Array.from(
      { length: 20 },
      (_, index) => `item:prior-${"p".repeat(20)}${index}`,
    );
    let displaceable = 0;
    fc.assert(
      fc.property(
        fc.array(fc.array(reference, { maxLength: 4 }), { minLength: 12, maxLength: 12 }),
        fc.integer({ min: 200, max: 2_000 }),
        fc.integer({ min: 6_000, max: 24_000 }),
        (gaps, outputChars, budget) => {
          const real = [
            message("item:u", "user", "Fix the build."),
            message("item:huge", "assistant", "a".repeat(80_000)),
            ...Array.from({ length: 9 }, (_, index) =>
              row(`item:c${index}`, "command_execution", "x".repeat(outputChars)),
            ),
            message("item:a", "assistant", "Done."),
          ];
          const mixed = real.flatMap((entry, at) => [
            entry,
            ...gaps[at]!.map((ref, n) => ({ ...ref, itemId: TurnItemId.make(`item:r${at}-${n}`) })),
          ]);
          const added = mixed.length - real.length;
          // The same ID and counter reservation on both sides leaves the fill order as the only difference.
          const pick = (messages: typeof mixed, omittedItems: number) =>
            selectHistory({
              messages,
              coverage: "c",
              omittedItems,
              omittedItemIds: priorIds,
              budget,
            });
          const alone = pick(real, 10 + added);
          const together = pick(mixed, 10);
          const realIds = new Set(real.map((entry) => entry.itemId));
          assert.deepEqual(
            together.messages.map((entry) => entry.itemId).filter((id) => realIds.has(id)),
            alone.messages.map((entry) => entry.itemId),
          );
          if (added > 20 && together.omittedItemIds.length > 20) displaceable += 1;

          // Preparation and delivery each select once; the ID must survive both.
          const prepared = selectHistory({ messages: mixed, coverage: "c", budget });
          const delivered = selectHistory({
            messages: prepared.messages,
            coverage: "c",
            omittedItems: prepared.omittedItems,
            omittedItemIds: prepared.omittedItemIds,
            budget: 6_000,
          });
          for (const { context } of [prepared, delivered]) assert.include(context, "item:huge");
          assert.isAtMost(historyCost(together.messages, together.context), budget);
        },
      ),
      { numRuns: 300, seed: 61588 },
    );
    assert.isAbove(displaceable, 0);
  });

  it("omits oversized multilingual items whole, preserves original constraints and recent work", () => {
    const candidates = [
      messages[0]!,
      message("huge", "assistant", "界🧪".repeat(20_000)),
      message("old", "assistant", "a".repeat(4_000)),
      messages[1]!,
    ];
    const selected = selectHistory({
      messages: candidates,
      coverage: "thread:handoff runs 1-4",
      budget: 3_000,
    });
    assert.deepEqual(selected.messages, messages);
    assert.equal(selected.omittedItems, 2);
    assert.isAtMost(historyCost(selected.messages, selected.context), 3_000);
  });

  describe("verbose command output at the default budget", () => {
    const item = (id: string, run: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: RunId.make(`run:${run}`),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const turn = (
      id: string,
      run: number,
      role: "user" | "assistant",
      text: string,
    ): OrchestrationV2HistoricalMessage => ({
      itemId: TurnItemId.make(id),
      role,
      text,
      threadId,
      runId: RunId.make(`run:${run}`),
      providerThreadId: providerThread.id,
      status: "completed",
      kind: role === "user" ? "user_message" : "assistant_message",
    });
    const user = (run: number, text: string) => turn(`u${run}`, run, "user", text);
    const assistant = (run: number, text: string) => turn(`a${run}`, run, "assistant", text);
    const command = (run: number, n: number, output: string) =>
      historicalMessage(
        limitCommandOutput({
          ...item(`c${run}-${n}`, run),
          type: "command_execution",
          input: `step ${n}`,
          output,
          exitCode: 0,
        }),
      )!;
    const budget = handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP);
    const conversationIds = (candidates: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
      candidates
        .filter((m) => m.kind === "user_message" || m.kind === "assistant_message")
        .map((m) => m.itemId);
    it("keeps every plan ahead of capped command output, and the latest command outcome", () => {
      const candidates = [1, 2, 3, 4, 5, 6].flatMap((run) => [
        user(run, `Write plan ${run}, run the command, then reply DONE_${run}.`),
        assistant(run, `1. Plan ${run} starts here.\n` + "word ".repeat(1_800)),
        command(run, 1, "X".repeat(8_500)),
        turn(`done${run}`, run, "assistant", `DONE_${run}`),
      ]);
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-6", budget });
      const ids = selected.messages.map((m) => m.itemId);
      assert.deepEqual(conversationIds(selected.messages), conversationIds(candidates));
      assert.include(ids, TurnItemId.make("c6-1"));
    });
  });

  it("points history recovery at the omitted items instead of a read from the thread's start", () => {
    const omitted = message("item:omitted", "assistant", "o".repeat(4_000));
    const selected = selectHistory({
      messages: [
        messages[0]!,
        omitted,
        ...Array.from({ length: 3 }, (_, i) => message(`item:recent-${i}`, "assistant", "recent")),
      ],
      coverage: handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 46 }, items: [] }),
      budget: 3_000,
    });
    assert.deepEqual(selected.omittedItemIds, [omitted.itemId]);
    assert.include(selected.context, omitted.itemId);
  });

  it("counts JSON escaping and UTF-8 bytes across many messages", () => {
    const candidates = Array.from({ length: 500 }, (_, i) =>
      message(`item:${i}`, i % 2 ? "assistant" : "user", '\u0000\\"🧪界'.repeat(15)),
    );
    for (const budget of [1_024, 4_000, 16_000]) {
      const selected = selectHistory({
        messages: candidates,
        coverage: "Retrieve omitted history",
        budget,
      });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      assert.isAbove(selected.omittedItems, 0);
    }
  });

  it("subtracts native usage, input, attachments, instructions and space for work", () => {
    const base = {
      tokenCap: 16_000,
      userText: "Continue",
      attachments: [],
      providerThread,
      nativeContextEstimate: 0,
      modelContextWindow: 32_000,
    };
    assert.isAtMost(handoffBudget(base), handoffByteCap(base.tokenCap));
    assert.isAbove(handoffBudget(base), 0);
    assert.isBelow(handoffBudget({ ...base, nativeContextEstimate: 8_000 }), handoffBudget(base));
    assert.equal(handoffBudget({ ...base, userText: "界".repeat(30_000) }), 0);
    assert.equal(
      handoffBudget({
        ...base,
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 23_000, maxTokens: 24_000 },
        },
      }),
      0,
    );
    for (const sizeBytes of [100_000, 10 * 1024 * 1024]) {
      const attachments = [
        {
          type: "image",
          id: "attachment",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes,
        },
      ];
      const withImage = handoffBudget({ ...base, attachments });
      assert.isAbove(withImage, 4_000);
      assert.isBelow(withImage, handoffBudget(base));
      assert.equal(handoffBudget({ ...base, attachments: [...attachments, ...attachments] }), 0);
      assert.equal(
        handoffBudget({
          ...base,
          tokenCap: 64_000,
          modelContextWindow: 1_000_000,
          userText: "x".repeat(70_000),
          attachments,
          providerThread: {
            ...providerThread,
            contextUsage: { usedTokens: 0, maxTokens: 1_000_000 },
          },
        }),
        64_000,
      );
    }
    assert.equal(handoffBudget({ ...base, tokenCap: 2_000 }), 8_000);
    // The work reserve never takes more than half of a small local window.
    for (const [modelContextWindow, nativeContextEstimate, expected] of [
      [8_192, 0, 4_093],
      [32_768, 0, 16_765],
      [131_072, 50_000, 48_301],
    ] as const) {
      assert.equal(
        handoffBudget({ ...base, tokenCap: 64_000, modelContextWindow, nativeContextEstimate }),
        expected,
      );
    }
  });

  it("keeps measured occupancy across a model change", () => {
    const previous = {
      usedTokens: 37_321,
      maxTokens: 258_400,
      autoCompactThreshold: 32_000,
    };
    assert.isNull(
      contextUsageForHandoff({
        sameNativeThread: false,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
    );
    assert.equal(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: true,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      previous,
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: { usedTokens: 30_000, maxTokens: 32_000, autoCompactThreshold: 31_000 },
        knownModelWindow: 1_000_000,
      }),
      { usedTokens: 30_000, maxTokens: 1_000_000 },
    );

    const preserved = contextUsageForHandoff({
      sameNativeThread: true,
      sameSelection: false,
      reuseTelemetry: false,
      previousUsage: previous,
    });
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [
          {
            type: "image",
            id: "screenshot-a",
            name: "a.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
          {
            type: "image",
            id: "screenshot-b",
            name: "b.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
        ],
        providerThread: { ...providerThread, contextUsage: preserved },
        nativeContextEstimate: 0,
        modelContextWindow: preserved?.maxTokens,
      }),
      64_000,
    );
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [],
        providerThread,
        nativeContextEstimate: 120_000,
      }),
      0,
    );
  });
});

describe("handoff budget property bounds (B1)", () => {
  const join = (parts: ReadonlyArray<string>) => parts.join("");
  const asciiTextArb = fc.string({ unit: "grapheme-ascii", maxLength: 24 });
  const cjkTextArb = fc
    .array(fc.constantFrom(..."中文测试漢字かなカナ한글，。！？".split("")), { maxLength: 16 })
    .map(join);
  const emojiTextArb = fc
    .array(fc.constantFrom("😀", "🚀", "👨‍👩‍👧‍👦", "𠀀"), { maxLength: 10 })
    .map(join);
  const mixedTextArb = fc.oneof(
    { weight: 2, arbitrary: asciiTextArb },
    { weight: 2, arbitrary: cjkTextArb },
    { weight: 2, arbitrary: emojiTextArb },
    { weight: 2, arbitrary: fc.string({ unit: "binary", maxLength: 16 }) },
  );
  const tokenCapArb = fc.constantFrom(1_024, 2_048, 4_096, 8_192, 16_000, 32_000, 64_000);
  const windowArb = fc.constantFrom(16_384, 32_768, 131_072, 1_000_000);

  it("estimates CJK and emoji with the shared conservative token units", () => {
    for (const text of ["中文测试", "😀🚀", "hello中", "👨‍👩‍👧‍👦"]) {
      assert.equal(estimateTextTokens(text), estimateTokens(text));
    }
    assert.isAbove(estimateTextTokens("中文测试"), Math.ceil(Buffer.byteLength("中文测试") / 4));
  });

  it("keeps byte and token bounds for ASCII/CJK/emoji/mixed text", () => {
    fc.assert(
      fc.property(
        mixedTextArb,
        mixedTextArb,
        tokenCapArb,
        windowArb,
        fc.integer({ min: 0, max: 4_000 }),
        (userText, messageText, tokenCap, window, native) => {
          const budget = handoffBudget({
            tokenCap,
            userText,
            attachments: [],
            providerThread,
            nativeContextEstimate: native,
            modelContextWindow: window,
          });
          assert.isTrue(Number.isSafeInteger(budget));
          assert.isAtLeast(budget, 0);
          assert.isAtMost(budget, handoffByteCap(tokenCap));
          assert.isAtMost(budget, 64_000);

          const candidates = Array.from({ length: 6 }, (_, index) =>
            message(`item:${index}`, index % 2 ? "assistant" : "user", messageText),
          );
          const coverage = "Retrieve omitted history";
          const selected = selectHistory({ messages: candidates, coverage, budget });
          const cost = historyCost(selected.messages, selected.context);
          assert.isAtMost(cost, budget);
          assert.isAtMost(
            estimateTokens(renderHistory(selected.messages, selected.context)),
            Math.ceil(budget / 2),
          );

          const heavier = handoffBudget({
            tokenCap,
            userText,
            attachments: [],
            providerThread,
            nativeContextEstimate: native + 1_000,
            modelContextWindow: window,
          });
          assert.isAtMost(heavier, budget);
          const moreText = handoffBudget({
            tokenCap,
            userText: `${userText}中文😀`,
            attachments: [],
            providerThread,
            nativeContextEstimate: native,
            modelContextWindow: window,
          });
          assert.isAtMost(moreText, budget);
        },
      ),
      { numRuns: 120 },
    );
  });

  it("caps fallback history budgets by both token cap and small windows", () => {
    fc.assert(
      fc.property(
        mixedTextArb,
        tokenCapArb,
        fc.integer({ min: 1, max: 8_000 }),
        (userText, tokenCap, native) => {
          const budget = handoffBudget({
            tokenCap,
            userText,
            attachments: [],
            providerThread,
            nativeContextEstimate: native,
            modelContextWindow: 16_384,
          });
          assert.isAtMost(budget, handoffByteCap(tokenCap));
          assert.isAtLeast(budget, 0);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("handoff delivery", () => {
  it.effect.each([{ native: true, label: "injected" }])(
    "records omitted recovery coverage separately from $label text",
    ({ native }) =>
      Effect.gen(function* () {
        const omittedBeforeDelivery = TurnItemId.make("item:omitted-during-preparation");
        const oversized = message("item:oversized", "user", "x".repeat(20_000));
        let durable: OrchestrationV2ContextHandoff = {
          ...handoff,
          history: {
            ...handoff.history!,
            messages: [...messages, oversized],
            omittedItems: 1,
            omittedItemIds: [omittedBeforeDelivery],
          },
        };
        const result = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: (value) => {
            assert.include(value.context, "omitted 2 items");
            assert.notInclude(
              value.messages.map((item) => item.itemId),
              oversized.itemId,
            );
            return Effect.succeed(native);
          },
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.equal(durable.delivery?.status, native ? "injected" : "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, native ? "injected" : "inline");
        assert.deepEqual(
          durable.delivery?.itemIds,
          messages.map((item) => item.itemId),
        );
        assert.deepEqual(durable.delivery?.omittedItemIds, [
          omittedBeforeDelivery,
          oversized.itemId,
        ]);
        assert.deepEqual(decodeHandoff(durable).delivery, durable.delivery);
      }),
  );

  it.effect("persists successful injection before turn start and skips it on retry", () =>
    Effect.gen(function* () {
      let durable = handoff;
      const history: unknown[] = [];
      const statuses: string[] = [];
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: (value: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
          Effect.sync(() => {
            history.push(...historyResponseItems(value.messages, value.context));
            return true;
          }),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
            statuses.push(value.delivery!.status);
          }),
      };
      const first = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(first.context, "");
      assert.deepEqual(statuses, ["pending", "injected"]);
      assert.lengthOf(history, 3);
      const second = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(second.context, "");
      assert.lengthOf(history, 3);
    }),
  );

  it.effect(
    "uses the same selection on explicit native fallback, marking only accepted input",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const result = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.include(result.context, messages[0]!.text);
        assert.include(result.context, messages[1]!.text);
        assert.equal(durable.delivery?.status, "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect(
    "defers unsupported compaction history until a normal turn without marking delivery uncertain",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const persist = (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          });
        const compact = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          deferInline: true,
          inject: () => Effect.succeed(false),
          persist,
        });
        yield* compact.delivered;
        assert.equal(compact.context, "");
        assert.isUndefined((() => durable.delivery)());
        const next = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist,
        });
        assert.include(next.context, messages[0]!.text);
        yield* next.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect("does not redeliver after ambiguous injection failure", () =>
    Effect.gen(function* () {
      let durable = handoff;
      let calls = 0;
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: () =>
          Effect.sync(() => {
            calls++;
          }).pipe(Effect.andThen(Effect.fail("connection lost"))),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          }),
      };
      yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(Effect.result);
      assert.equal(durable.delivery?.status, "pending");
      const retry = yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(
        Effect.result,
      );
      assert.equal(retry._tag, "Failure");
      assert.equal(calls, 1);
    }),
  );

  it.effect("budgets multiple handoffs together and skips previously delivered items", () =>
    Effect.gen(function* () {
      const extra = {
        ...handoff,
        id: ContextHandoffId.make("handoff:two"),
        history: {
          ...handoff.history!,
          messages: [...messages, message("item:three", "assistant", "Latest result")],
        },
      };
      let delivered: ReadonlyArray<unknown> = [];
      yield* deliverContextHandoffs({
        handoffs: [handoff, extra],
        providerThread,
        budget: 2_500,
        alreadyDeliveredItemIds: new Set(["item:one"]),
        inject: (value) =>
          Effect.sync(() => {
            delivered = historyResponseItems(value.messages, value.context);
            return true;
          }),
        persist: () => Effect.void,
      });
      const serialized = yield* encodeJson(delivered);
      assert.isAtMost(Buffer.byteLength(serialized), 2_500);
      assert.notInclude(serialized, "Preserve every line");
      assert.equal(serialized.split("Partial work").length - 1, 1);
      assert.include(serialized, "Latest result");
    }),
  );

  // https://github.com/pingdotgg/n9code/issues/48600
  it.effect("fits a short retry handoff into a large window that has not reached compaction", () =>
    Effect.gen(function* () {
      const resumed: OrchestrationV2ProviderThread = {
        ...providerThread,
        contextUsage: { usedTokens: 789_161, maxTokens: 1_000_000 },
      };
      const budget = handoffBudget({
        tokenCap: 16_000,
        userText: "Continue",
        attachments: [],
        providerThread: resumed,
        nativeContextEstimate: 0,
        modelContextWindow: 1_000_000,
      });
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread: resumed,
        budget,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Success");
    }),
  );

  it.effect("fails before delivery when even the coverage marker cannot fit", () =>
    Effect.gen(function* () {
      let calls = 0;
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread,
        budget: 0,
        alreadyDeliveredItemIds: new Set(),
        inject: () =>
          Effect.sync(() => {
            calls++;
            return true;
          }),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(calls, 0);
    }),
  );

  // regression: #48992 Antigravity ran `/teamwork` and `/goal` quoted in inline handoff history as user commands.
  it.effect("keeps slash commands quoted in inline history from reading as commands", () =>
    Effect.gen(function* () {
      const line = "Goals /goal Swarms /swarm Agent teams /teamwork";
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: {
              ...handoff.history!,
              messages: [
                message("item:ask", "user", `Reply with exactly: ${line}`),
                message("item:reply", "assistant", line),
              ],
            },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      });
      assert.include(result.context, "Agent teams");
      assert.notMatch(result.context, /(?:^|\s)\/(?:goal|swarm|teamwork)\b/u);
    }),
  );
});
