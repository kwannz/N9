// 职责：验证上下文窗口推导的自定义模型优先级、缺失测量兜底、自动压缩语义与压缩建议。
// 边界：只调用纯状态函数与契约 fixture，不接触真实 provider 或网络。
// 不变量：百分比与剩余 token 始终在合法范围；属性测试覆盖随机配置与用量组合。
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type ServerSettings,
} from "@n9tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@n9tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  compactBeforeSendTokens,
  customModelContextWindow,
  deriveLatestContextWindowSnapshot,
  resolveContextWindowMaxTokens,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly promptCacheTtlMs?: number;
    readonly now?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly source?: ProviderInstanceId;
    readonly selected?: ProviderInstanceId;
    readonly onlyEarlierConversationUsage?: boolean;
    readonly unstartedFork?: boolean;
    readonly slashCommands?: ReadonlyArray<string>;
    readonly dismissed?: boolean;
    readonly heldQueue?: boolean;
    readonly pendingRequest?: boolean;
    readonly onlyCompactMessages?: boolean;
    readonly promptOutsideWindow?: boolean;
    readonly text?: string;
    readonly threadIdle?: boolean;
    readonly rewound?: boolean;
  } = {},
) {
  const source = overrides.source ?? claude;
  const sourceSelection = {
    instanceId: source,
    model: source === codex ? "gpt-5.4" : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: codex, driver: "codex", groupKey: "codex:~/.codex" },
  ].map(({ instanceId, driver, groupKey }) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey },
    slashCommands: (overrides.slashCommands ?? ["compact"]).map((name) => ({ name })),
  })) as unknown as ReadonlyArray<ServerProvider>;
  const providerThread = (id: string) => ({
    id: ProviderThreadId.make(id),
    driver: providers.find((provider) => provider.instanceId === source)!.driver,
    providerInstanceId: source,
    contextUsage: null,
    updatedAt: DateTime.makeUnsafe(lastTurnAt),
  });
  const visibleTurnItems =
    overrides.promptOutsideWindow === true
      ? [{ item: { type: "assistant_message", text: "Build fixed" } }]
      : [
          {
            item: {
              type: "user_message",
              runId: RunId.make("run-1"),
              text: overrides.onlyCompactMessages === true ? "/compact" : "Fix the build",
              attachments: [],
            },
          },
        ];
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      providerInstanceId: source,
      modelSelection: sourceSelection,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-current"),
    },
    providerThreads: [
      providerThread("provider-thread-earlier"),
      providerThread("provider-thread-current"),
    ],
    providerTurns: [
      {
        providerThreadId: ProviderThreadId.make(
          overrides.onlyEarlierConversationUsage === true
            ? "provider-thread-earlier"
            : "provider-thread-current",
        ),
        runAttemptId: "attempt-1",
        tokenUsage: {
          usedTokens: overrides.usedTokens ?? 293_611,
          updatedAt: lastTurnAt,
          ...(overrides.promptCacheTtlMs === undefined
            ? {}
            : { promptCacheTtlMs: overrides.promptCacheTtlMs }),
        },
      },
    ],
    runs: [
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        providerInstanceId: source,
        modelSelection: sourceSelection,
        status: overrides.rewound === true ? "rolled_back" : "completed",
        startedAt: "2026-10-30T14:20:00.000Z",
        contextHandoffId: null,
      },
      ...(overrides.heldQueue === true
        ? [{ id: RunId.make("queued-run"), status: "queued", queueHeld: true, startedAt: null }]
        : []),
    ],
    attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    runtimeRequests: [
      ...(overrides.dismissed === true
        ? [
            {
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : []),
      ...(overrides.pendingRequest === true ? [{ kind: "approval", status: "pending" }] : []),
    ],
    visibleTurnItems,
  } as unknown as ThreadStructure;
  if (overrides.unstartedFork === true) {
    Object.assign(projection, {
      thread: {
        ...projection.thread,
        activeProviderThreadId: null,
        forkedFrom: { type: "run", threadId: "source-thread", runId: "source-run" },
      },
      runs: [],
      providerThreads: [],
      providerTurns: [],
      contextTransfers: [
        {
          type: "fork",
          targetThreadId: projection.thread.id,
          sourceThreadId: "source-thread",
          sourcePoint: { runId: "source-run" },
          sourceProviderInstanceId: source,
          status: "pending",
          sourceTokenUsage: { usedTokens: 293_611, updatedAt: lastTurnAt },
        },
      ],
    });
  }
  const selected = overrides.selected ?? claude;
  return {
    projection,
    visibleTurnItems: visibleTurnItems as never,
    selection: {
      instanceId: selected,
      model: selected === codex ? "gpt-5.4" : "claude-opus-4-6",
    },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides.settings },
    text: overrides.text ?? "back again",
    threadIdle: overrides.threadIdle ?? true,
    now: overrides.now ?? returnedAt,
  };
}

describe("compactBeforeSendTokens", () => {
  it.each([
    { name: "a stale Claude thread over 200K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 200K", usedTokens: 150_000, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expected: false,
    },
    { name: "while the thread is working", threadIdle: false, expected: false },
    { name: "after the turn that filled it was rewound", rewound: true, expected: false },
  ] as const)("$name", ({ name: _name, expected, ...overrides }) => {
    expect(compactBeforeSendTokens(sendInput(overrides as Parameters<typeof sendInput>[0]))).toBe(
      expected ? 293_611 : null,
    );
  });
});

const compactionItem = (afterTokenCount?: number) => ({
  item: {
    id: "compaction-context" as never,
    threadId: "thread-context" as never,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
    type: "compaction" as const,
    driver: null,
    beforeTokenCount: 120_000,
    ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
  },
});

const n9Harness = ProviderInstanceId.make("n9-harness");

const customModelSettings = (contextWindow: number): Pick<ServerSettings, "providerInstances"> =>
  ({
    providerInstances: {
      [codex]: {
        driver: ProviderDriverKind.make("codex"),
        config: {
          customModels: [{ slug: "gpt-custom", contextWindow }],
        },
      },
    },
  }) as Pick<ServerSettings, "providerInstances">;

describe("context window model configuration and missing measurements", () => {
  it("prefers CustomModelEntry.contextWindow over live and provider windows", () => {
    const settings = customModelSettings(64_000);
    expect(customModelContextWindow(settings, codex, "gpt-custom")).toBe(64_000);
    expect(customModelContextWindow(settings, codex, "other-model")).toBeNull();
    expect(customModelContextWindow(settings, claude, "gpt-custom")).toBeNull();
    expect(
      resolveContextWindowMaxTokens({
        configuredContextWindow: 64_000,
        liveMaxTokens: 200_000,
        providerMaxTokens: 300_000,
      }),
    ).toBe(64_000);
    expect(
      resolveContextWindowMaxTokens({ liveMaxTokens: 200_000, providerMaxTokens: 300_000 }),
    ).toBe(200_000);
    expect(resolveContextWindowMaxTokens({ providerMaxTokens: 300_000 })).toBe(300_000);

    const liveUsage = {
      usedTokens: 30_000,
      maxTokens: 200_000,
      updatedAt: "2026-06-21T00:00:00.000Z",
    };
    const snapshot = deriveLatestContextWindowSnapshot([], liveUsage, null, {
      providerInstanceId: codex,
      model: "gpt-custom",
      settings,
    });
    expect(snapshot?.maxTokens).toBe(64_000);
    expect(snapshot?.remainingTokens).toBe(34_000);
    expect(snapshot?.usageSource).toBe("live");
  });

  it("keeps a visible snapshot when a compaction has no afterTokenCount", () => {
    const snapshot = deriveLatestContextWindowSnapshot(
      [compactionItem()],
      {
        usedTokens: 90_000,
        maxTokens: 200_000,
        updatedAt: "2026-06-19T00:00:00.000Z",
      },
      null,
      { configuredContextWindow: 100_000 },
    );
    expect(snapshot).not.toBeNull();
    expect(snapshot).toMatchObject({
      usedTokens: 0,
      maxTokens: 100_000,
      usedPercentage: 0,
      remainingPercentage: 100,
      usageSource: "compaction_estimate",
    });
    expect(snapshot?.compactsAutomatically).toBeNull();
  });

  it("never hardcodes automatic compaction when the provider does not report it", () => {
    const liveSnap = deriveLatestContextWindowSnapshot([], {
      usedTokens: 10,
      updatedAt: "2026-06-21T00:00:00.000Z",
    });
    expect(liveSnap?.compactsAutomatically).toBeNull();
    const known = deriveLatestContextWindowSnapshot(
      [],
      { usedTokens: 10, updatedAt: "2026-06-21T00:00:00.000Z" },
      {
        id: ProviderThreadId.make("provider-thread"),
        contextUsage: {
          usedTokens: 10,
          compactsAutomatically: true,
          autoCompactThreshold: 150_000,
        },
        updatedAt: DateTime.makeUnsafe("2026-06-21T00:00:00.000Z"),
      },
    );
    expect(known?.compactsAutomatically).toBe(true);
    const compactionWithKnown = deriveLatestContextWindowSnapshot([compactionItem(2_000)], null, {
      id: ProviderThreadId.make("provider-thread"),
      contextUsage: {
        usedTokens: 2_000,
        maxTokens: 200_000,
        compactsAutomatically: false,
      },
      updatedAt: DateTime.makeUnsafe("2026-06-19T00:00:00.000Z"),
    });
    expect(compactionWithKnown?.compactsAutomatically).toBe(false);
    expect(compactionWithKnown?.usageSource).toBe("compaction");
  });

  it("∀ n9-harness custom models: bare and prefixed model slugs resolve the configured window", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u),
        fc.integer({ min: 1, max: 1_000_000 }),
        (slug, contextWindow) => {
          const settings = {
            providerInstances: {
              [n9Harness]: {
                driver: ProviderDriverKind.make("n9"),
                config: {
                  customModels: [{ slug, contextWindow }],
                },
              },
            },
          } as Pick<ServerSettings, "providerInstances">;
          expect(customModelContextWindow(settings, n9Harness, slug)).toBe(contextWindow);
          expect(customModelContextWindow(settings, n9Harness, `n9-harness/${slug}`)).toBe(
            contextWindow,
          );
          expect(
            customModelContextWindow(settings, n9Harness, `n9-harness/${slug}-other`),
          ).toBeNull();
          expect(customModelContextWindow(settings, n9Harness, `unprefixed-${slug}`)).toBeNull();
          expect(customModelContextWindow(settings, codex, `n9-harness/${slug}`)).toBeNull();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("∀ measurements: percentages, remaining tokens and custom-window priority stay consistent", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 500_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 500_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 500_000 }), { nil: undefined }),
        (afterTokenCount, liveMax, providerMax, configured) => {
          const providerThread =
            providerMax === undefined
              ? null
              : {
                  id: ProviderThreadId.make("provider-thread"),
                  contextUsage: { usedTokens: 1_000, maxTokens: providerMax },
                  updatedAt: DateTime.makeUnsafe("2026-06-19T00:00:00.000Z"),
                };
          const liveUsage =
            liveMax === undefined
              ? null
              : { usedTokens: 2_000, maxTokens: liveMax, updatedAt: "2026-06-18T00:00:00.000Z" };
          const snapshot = deriveLatestContextWindowSnapshot(
            [compactionItem(afterTokenCount)],
            liveUsage,
            providerThread,
            configured === undefined ? {} : { configuredContextWindow: configured },
          );
          expect(snapshot).not.toBeNull();
          const expectedMax = configured ?? liveMax ?? providerMax ?? null;
          expect(snapshot?.maxTokens).toBe(expectedMax);
          if (expectedMax === null) {
            expect(snapshot?.usedPercentage).toBeNull();
            expect(snapshot?.remainingTokens).toBeNull();
          } else {
            expect(snapshot?.usedPercentage).not.toBeNull();
          }
          if (snapshot?.usedPercentage != null) {
            expect(snapshot.usedPercentage).toBeGreaterThanOrEqual(0);
            expect(snapshot.usedPercentage).toBeLessThanOrEqual(100);
            expect(snapshot.remainingPercentage).toBeCloseTo(100 - snapshot.usedPercentage, 5);
          }
          if (snapshot?.maxTokens != null) {
            expect(snapshot.remainingTokens).toBe(
              Math.max(0, Math.round(snapshot.maxTokens - snapshot.usedTokens)),
            );
          }
          expect(["compaction", "compaction_estimate"]).toContain(snapshot?.usageSource);
          if (afterTokenCount === undefined) {
            expect(snapshot?.usedTokens).toBe(0);
            expect(snapshot?.usageSource).toBe("compaction_estimate");
          } else {
            expect(snapshot?.usedTokens).toBe(afterTokenCount);
            expect(snapshot?.usageSource).toBe("compaction");
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
