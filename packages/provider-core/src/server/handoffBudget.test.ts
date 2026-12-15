// 职责：验证 handoff 预算对时区时间、NaN/负/无穷大数值的钳位与分配不变量。
// 边界与依赖：纯函数测试，不依赖数据库、时钟或流程 I/O。
// 核心不变量：预算结果为 [0, min(tokenCap, 64KB)] 内的安全整数；非法时间与数值不传播 NaN。

import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  ProviderTurnId,
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as fc from "fast-check";
import {
  contextUsageForHandoff,
  handoffBudget,
  handoffByteCap,
  latestNativeContextUsage,
} from "./handoffBudget.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const threadId = ThreadId.make("thread:handoff-budget");
const providerThreadId = ProviderThreadId.make("provider-thread:handoff-budget");
const modelSelection = { instanceId, model: "gpt-5.4" } satisfies ModelSelection;
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver,
  providerInstanceId: instanceId,
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver, strength: "strong", nativeId: "native:handoff-budget" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};

type UsageInput = {
  readonly usedTokens: number;
  readonly maxTokens?: number;
  readonly autoCompactThreshold?: number;
  readonly updatedAt: string;
};

const usageProjection = (
  usages: ReadonlyArray<UsageInput>,
): Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs"> =>
  ({
    providerTurns: usages.map((usage, index) => ({
      id: ProviderTurnId.make(`turn:${index}`),
      providerThreadId,
      nodeId: NodeId.make(`node:${index}`),
      runAttemptId: RunAttemptId.make(`attempt:${index}`),
      nativeTurnRef: null,
      ordinal: index + 1,
      status: "completed",
      startedAt: null,
      completedAt: null,
      tokenUsage: usage,
    })),
    attempts: usages.map((_, index) => ({
      id: RunAttemptId.make(`attempt:${index}`),
      nativeThreadId: "native:handoff-budget",
      runId: RunId.make(`run:${index}`),
      attemptOrdinal: 1,
      rootNodeId: NodeId.make(`node:${index}`),
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "completed",
      startedAt: null,
      completedAt: null,
    })),
    runs: usages.map((_, index) => ({
      id: RunId.make(`run:${index}`),
      threadId,
      ordinal: index + 1,
      providerInstanceId: instanceId,
      modelSelection: { ...modelSelection, model: `model-${index}` },
      providerThreadId,
      userMessageId: MessageId.make(`message:${index}`),
      rootNodeId: NodeId.make(`node:${index}`),
      activeAttemptId: RunAttemptId.make(`attempt:${index}`),
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    })),
  }) as unknown as Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">;

const baseInput = {
  tokenCap: 16_000,
  userText: "Continue",
  attachments: [],
  providerThread,
  nativeContextEstimate: 0,
  modelContextWindow: 32_000,
} as const;

describe("handoffBudget numeric and timestamp hardening", () => {
  it("compares usage timestamps as instants across timezone offsets", () => {
    const projection = usageProjection([
      { usedTokens: 1_000, updatedAt: "2026-01-01T02:00:00.000Z" },
      // 05:00Z, later than 02:00Z even though lexicographic order says otherwise.
      { usedTokens: 2_000, updatedAt: "2026-01-01T00:00:00.000-05:00" },
    ]);
    const latest = latestNativeContextUsage(projection, providerThread);
    assert.equal(latest?.usage.usedTokens, 2_000);
    assert.equal(latest?.modelSelection.model, "model-1");
  });

  it("falls back safely for invalid usage timestamps", () => {
    const projection = usageProjection([
      { usedTokens: 1_000, updatedAt: "not-a-date" },
      { usedTokens: 2_000, updatedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    const latest = latestNativeContextUsage(projection, providerThread);
    assert.equal(latest?.usage.usedTokens, 1_000);
    assert.isTrue(Number.isFinite(latest?.usage.usedTokens));
  });

  it("clamps NaN, negative, and infinite caps and usage", () => {
    assert.equal(handoffByteCap(Number.NaN), 0);
    assert.equal(handoffByteCap(-1), 0);
    assert.equal(handoffByteCap(-Infinity), 0);
    assert.equal(handoffByteCap(Infinity), 64_000);
    assert.equal(handoffByteCap(1_000), 4_000);

    for (const tokenCap of [Number.NaN, -5, -Infinity, Infinity]) {
      const budget = handoffBudget({ ...baseInput, tokenCap });
      assert.isTrue(Number.isSafeInteger(budget));
      assert.isAtLeast(budget, 0);
      assert.isAtMost(budget, handoffByteCap(tokenCap));
    }
    for (const usage of [
      { usedTokens: Number.NaN, maxTokens: Number.NaN, autoCompactThreshold: Number.NaN },
      { usedTokens: -100, maxTokens: -1, autoCompactThreshold: 0 },
      { usedTokens: Infinity, maxTokens: Infinity, autoCompactThreshold: Infinity },
      { usedTokens: 1_000, maxTokens: Infinity, autoCompactThreshold: Infinity },
    ]) {
      const budget = handoffBudget({
        ...baseInput,
        providerThread: { ...providerThread, contextUsage: usage },
        nativeContextEstimate: Number.NaN,
        modelContextWindow: Number.NaN,
      });
      assert.isTrue(Number.isSafeInteger(budget));
      assert.isAtLeast(budget, 0);
      assert.isAtMost(budget, 64_000);
    }
    assert.equal(
      handoffBudget({
        ...baseInput,
        providerThread: { ...providerThread, contextUsage: { usedTokens: Infinity } },
      }),
      0,
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: true,
        previousUsage: {
          usedTokens: Number.NaN,
          maxTokens: Infinity,
          autoCompactThreshold: Number.NaN,
        },
      }),
      { usedTokens: 0 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: true,
        reuseTelemetry: true,
        previousUsage: {
          usedTokens: Number.NaN,
          maxTokens: Infinity,
          autoCompactThreshold: Number.NaN,
        },
      }),
      { usedTokens: 0 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: { usedTokens: 100, maxTokens: 1_000 },
        knownModelWindow: Infinity,
      }),
      { usedTokens: 100, maxTokens: 1_000 },
    );
  });

  it("∀ numeric inputs: handoff budget stays finite and bounded", () => {
    const numberArb = fc.constantFrom(
      Number.NaN,
      -Infinity,
      -100,
      -1,
      0,
      1,
      100,
      1_000,
      16_000,
      64_000,
      1_000_000,
      Infinity,
    );
    const timestampArb = fc.constantFrom(
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000-05:00",
      "2026-01-01T00:00:00.000+09:00",
      "invalid",
    );
    fc.assert(
      fc.property(
        numberArb,
        numberArb,
        numberArb,
        numberArb,
        numberArb,
        fc.array(timestampArb, { minLength: 1, maxLength: 4 }),
        (tokenCap, usedTokens, maxTokens, threshold, native, timestamps) => {
          const byteCap = handoffByteCap(tokenCap);
          assert.isTrue(Number.isFinite(byteCap));
          assert.isAtLeast(byteCap, 0);
          assert.isAtMost(byteCap, 64_000);

          const projection = usageProjection(
            timestamps.map((updatedAt, index) => ({
              usedTokens: usedTokens + index,
              maxTokens,
              autoCompactThreshold: threshold,
              updatedAt,
            })),
          );
          const latest = latestNativeContextUsage(projection, providerThread);
          assert.isDefined(latest);
          assert.isTrue(Number.isFinite(latest?.usage.usedTokens));

          const budget = handoffBudget({
            tokenCap,
            userText: "Continue",
            attachments: [],
            providerThread: {
              ...providerThread,
              contextUsage: { usedTokens, maxTokens, autoCompactThreshold: threshold },
            },
            nativeContextEstimate: native,
            modelContextWindow: maxTokens,
          });
          assert.isTrue(Number.isSafeInteger(budget));
          assert.isAtLeast(budget, 0);
          assert.isAtMost(budget, byteCap);
          assert.isAtMost(budget, 64_000);
        },
      ),
      { numRuns: 300 },
    );
  });
});
