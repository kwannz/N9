// 职责：I35 的来源过滤测试：每种非人类来源都不置位；Labs 与关键词开关关闭时同样不置位。
// 边界：只测来源判定与许可合成；正文解析的代码围栏规则在 permission.test.ts 与 shared 选择器测试里。
// 不变量：只有 createdBy=user、来自 web/mobile、带 run 且无任何投递标记的消息能携带许可。

import * as fc from "fast-check";
import * as DateTime from "effect/DateTime";
import {
  GuestMessageId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@n9tools/contracts";
import type { OrchestrationV2TurnItem } from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  continuationRunIds,
  isHumanAuthoredMessage,
  messageWorkflowPermission,
  messagesWorkflowPermission,
  steerWorkflowPermissionCandidates,
  ultracodeOptionSelected,
  workflowMessageSource,
  type ContinuationRunFields,
  type HumanMessageFields,
} from "./permissionSource.ts";

const human: HumanMessageFields = {
  createdBy: "user",
  creationSource: "web",
  runId: "run:1",
};
const enabled = {
  workflowsEnabled: true,
  keywordEnabled: true,
  ultracode: false,
};

describe("workflow message sources", () => {
  it("accepts only a person typing in a web or mobile client", () => {
    expect(workflowMessageSource(human)).toBe("human");
    expect(workflowMessageSource({ ...human, creationSource: "mobile" })).toBe("human");
    expect(isHumanAuthoredMessage(human)).toBe(true);
  });

  // I35：逐项覆盖对齐表里的非交互来源。
  const excluded: ReadonlyArray<{
    readonly name: string;
    readonly message: HumanMessageFields;
    readonly source: ReturnType<typeof workflowMessageSource>;
  }> = [
    {
      name: "a scheduled task prompt",
      message: { ...human, scheduledTaskId: "task:1" },
      source: "scheduled_task_or_webhook",
    },
    {
      name: "a webhook payload (webhook runs arrive as scheduled tasks)",
      message: { ...human, scheduledTaskId: "task:webhook" },
      source: "scheduled_task_or_webhook",
    },
    {
      name: "a message another agent sent with senderThreadId",
      message: { ...human, createdBy: "agent", senderThreadId: "thread:agent" },
      source: "agent",
    },
    {
      name: "a message from an agent in a linked environment",
      message: {
        ...human,
        createdBy: "agent",
        linkedSender: { environmentId: "environment:link", threadId: "thread:link" },
      },
      source: "linked_agent",
    },
    {
      name: "a delegated task completion",
      message: { ...human, delegatedCompletion: { parentRunId: "run:parent", taskIds: [] } },
      source: "delegated_completion",
    },
    {
      name: "a handoff written by the server",
      message: { ...human, createdBy: "agent", creationSource: "server" },
      source: "handoff",
    },
    {
      name: "an imported comment with no run",
      message: { ...human, creationSource: "server", runId: null },
      source: "imported_comment",
    },
    {
      name: "another environment's imported history",
      message: { ...human, runId: null },
      source: "imported_comment",
    },
    {
      name: "a system wake or notification",
      message: { ...human, notification: { source: { kind: "monitor" } } },
      source: "system_wake",
    },
    {
      name: "an idle compaction prompt",
      message: { ...human, idleCompaction: "onReturn" },
      source: "system_wake",
    },
    {
      name: "a provider-native workflow script",
      message: { ...human, workflowScript: true },
      source: "system_wake",
    },
    {
      name: "a message dispatched through N9's tools",
      message: { ...human, creationSource: "mcp" },
      source: "agent",
    },
    {
      name: "a guest message the owner approved and sent",
      message: { ...human, context: { guest: { guestMessageId: "guest:1" } } },
      source: "guest",
    },
  ];

  it.each(excluded)("never grants for $name", ({ message, source }) => {
    expect(workflowMessageSource(message)).toBe(source);
    expect(isHumanAuthoredMessage(message)).toBe(false);
    expect(
      messageWorkflowPermission({ message, text: "ultracode: audit", ...enabled }),
    ).toBeUndefined();
  });

  it("requires Labs on, even for a human message with Ultracode", () => {
    expect(
      messageWorkflowPermission({
        message: human,
        text: "ultracode: audit",
        ...enabled,
        workflowsEnabled: false,
        ultracode: true,
      }),
    ).toBeUndefined();
  });

  it("requires the keyword setting for a keyword grant", () => {
    expect(
      messageWorkflowPermission({ message: human, text: "ultracode: audit", ...enabled }),
    ).toEqual({ granted: true, source: "keyword" });
    expect(
      messageWorkflowPermission({
        message: human,
        text: "ultracode: audit",
        ...enabled,
        keywordEnabled: false,
      }),
    ).toBeUndefined();
  });

  it("lets the standing Ultracode selection win over the keyword setting", () => {
    expect(
      messageWorkflowPermission({
        message: human,
        text: "plain request",
        ...enabled,
        keywordEnabled: false,
        ultracode: true,
      }),
    ).toEqual({ granted: true, source: "ultracode" });
  });

  it("reads only a boolean true as the Ultracode selection", () => {
    expect(ultracodeOptionSelected({ options: [{ id: "ultracode", value: true }] })).toBe(true);
    expect(ultracodeOptionSelected({ options: [{ id: "ultracode", value: false }] })).toBe(false);
    expect(ultracodeOptionSelected({ options: [{ id: "ultracode", value: "true" }] })).toBe(false);
    expect(ultracodeOptionSelected({ options: [] })).toBe(false);
    expect(ultracodeOptionSelected(null)).toBe(false);
  });

  // P74-L02：旧式 effort 档位等价于开关，但显式 ultracode 选项永远优先。
  it("accepts the legacy effort level unless an explicit ultracode option decides", () => {
    expect(ultracodeOptionSelected({ options: [{ id: "effort", value: "ultracode" }] })).toBe(true);
    expect(ultracodeOptionSelected({ options: [{ id: "effort", value: "xhigh" }] })).toBe(false);
    expect(
      ultracodeOptionSelected({
        options: [
          { id: "effort", value: "ultracode" },
          { id: "ultracode", value: false },
        ],
      }),
    ).toBe(false);
    expect(
      ultracodeOptionSelected({
        options: [
          { id: "effort", value: "high" },
          { id: "ultracode", value: true },
        ],
      }),
    ).toBe(true);
    expect(ultracodeOptionSelected({ options: [{ id: "effort", value: "true" }] })).toBe(false);
  });

  it("∀ option lists: legacy effort grants exactly when no explicit ultracode option exists", () => {
    const option = fc.oneof(
      fc.record({
        id: fc.constant("ultracode"),
        value: fc.oneof(fc.boolean(), fc.constant("true")),
      }),
      fc.record({
        id: fc.constant("effort"),
        value: fc.constantFrom("low", "medium", "high", "xhigh", "ultracode", "true"),
      }),
      fc.record({
        id: fc.constantFrom("fastMode", "speed", "model"),
        value: fc.oneof(fc.boolean(), fc.constant("ultracode")),
      }),
    );
    fc.assert(
      fc.property(fc.array(option, { maxLength: 8 }), (options) => {
        const explicit = options.find((value) => value.id === "ultracode");
        const legacyEffort = options.some(
          (value) => value.id === "effort" && value.value === "ultracode",
        );
        expect(ultracodeOptionSelected({ options })).toBe(
          explicit === undefined ? legacyEffort : explicit.value === true,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("∀ message fields: a grant implies a human message, Labs on, and a source", () => {
    const actors = ["user", "agent", "system"] as const;
    const sources = ["web", "mobile", "mcp", "provider", "server"] as const;
    const flags = fc.record({
      createdBy: fc.constantFrom(...actors),
      creationSource: fc.constantFrom(...sources),
      scheduledTaskId: fc.option(fc.constant("task:1"), { nil: undefined }),
      senderThreadId: fc.option(fc.constant("thread:agent"), { nil: undefined }),
      linkedSender: fc.option(fc.constant({}), { nil: undefined }),
      delegatedCompletion: fc.option(fc.constant({}), { nil: undefined }),
      notification: fc.option(fc.constant({}), { nil: undefined }),
      idleCompaction: fc.option(fc.constant("onReturn"), { nil: undefined }),
      workflowScript: fc.option(fc.boolean(), { nil: undefined }),
      context: fc.option(fc.constant({ guest: { guestMessageId: "guest:1" } }), {
        nil: undefined,
      }),
      runId: fc.option(fc.constant("run:1"), { nil: null }),
    });
    const text = fc.constantFrom("ultracode: audit", "`ultracode:`", "plain");
    fc.assert(
      fc.property(
        flags,
        text,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (message, body, workflowsEnabled, keywordEnabled, ultracode) => {
          const permission = messageWorkflowPermission({
            message,
            text: body,
            workflowsEnabled,
            keywordEnabled,
            ultracode,
          });
          if (permission === undefined) return;
          expect(workflowsEnabled).toBe(true);
          expect(isHumanAuthoredMessage(message)).toBe(true);
          expect(message.context?.guest).toBeUndefined();
          // Ultracode wins; otherwise the body must carry a standalone keyword.
          if (permission.source === "keyword") {
            expect(ultracode).toBe(false);
            expect(keywordEnabled).toBe(true);
            expect(body).toBe("ultracode: audit");
          } else {
            expect(permission.source).toBe("ultracode");
            expect(ultracode).toBe(true);
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

it("counts a steer message's keyword licence, but only for a human steer", () => {
  const steer = (message: HumanMessageFields, text: string) => ({ message, text });
  const humanSteer = { ...human, inputIntent: "steer" as const };
  expect(
    messageWorkflowPermission({
      message: human,
      text: "plain request",
      steer: [steer(humanSteer, "ultracode: audit")],
      ...enabled,
    }),
  ).toEqual({ granted: true, source: "keyword" });
  // A guest's steer is forwarded by the owner, but the words are the guest's.
  expect(
    messageWorkflowPermission({
      message: human,
      text: "plain request",
      steer: [steer({ ...humanSteer, context: { guest: {} } }, "ultracode: audit")],
      ...enabled,
    }),
  ).toBeUndefined();
  // A non-human initiating message does not block a human steer from granting.
  expect(
    messageWorkflowPermission({
      message: { ...human, notification: { source: { kind: "monitor" } } },
      text: "",
      steer: [steer(humanSteer, "ultracode: audit")],
      ...enabled,
    }),
  ).toEqual({ granted: true, source: "keyword" });
  // The keyword setting still applies to the steer text.
  expect(
    messageWorkflowPermission({
      message: human,
      text: "plain request",
      steer: [steer(humanSteer, "ultracode: audit")],
      ...enabled,
      keywordEnabled: false,
    }),
  ).toBeUndefined();
});

it("∀ message lists: a grant iff some human candidate is eligible", () => {
  const candidate = fc.record({
    text: fc.constantFrom("ultracode: audit", "plain", "`ultracode:`", "x\n\n    ultracode: y"),
    inputIntent: fc.constantFrom("turn_start", "queued_turn", "steer", "promoted_queued_to_steer"),
    human: fc.boolean(),
  });
  fc.assert(
    fc.property(
      fc.array(candidate, { maxLength: 6 }),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (candidates, workflowsEnabled, keywordEnabled, ultracode) => {
        const messages = candidates.map((value) => ({
          message: value.human
            ? ({ ...human, inputIntent: value.inputIntent } satisfies HumanMessageFields)
            : ({
                ...human,
                inputIntent: value.inputIntent,
                context: { guest: { guestMessageId: "guest:1" } },
              } satisfies HumanMessageFields),
          text: value.text,
        }));
        const permission = messagesWorkflowPermission({
          messages,
          workflowsEnabled,
          keywordEnabled,
          ultracode,
        });
        const hasHuman = candidates.some((value) => value.human);
        const hasKeyword = candidates.some(
          (value) => value.human && value.text === "ultracode: audit" && keywordEnabled,
        );
        const expected = workflowsEnabled && hasHuman && (ultracode || hasKeyword);
        expect(permission !== undefined).toBe(expected);
        if (permission === undefined) return;
        // Ultracode's standing licence wins over any keyword; otherwise the keyword is the source.
        expect(permission.source).toBe(ultracode ? "ultracode" : "keyword");
        expect(hasHuman).toBe(true);
        expect(workflowsEnabled).toBe(true);
      },
    ),
    { numRuns: 400 },
  );
});

const now = DateTime.makeUnsafe(0);

/** steer 候选的来源种类；只有 human 能置位许可。 */
type TurnItemSource = "human" | "guest" | "agent" | "agent_thread" | "scheduled" | "wake";

/** 一条 user_message turn item；只填许可判定会读到的字段，其余按投影的真实形状补齐。 */
const userTurnItem = (input: {
  readonly messageId: string;
  readonly text: string;
  readonly inputIntent: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
  readonly source?: TurnItemSource | undefined;
}): OrchestrationV2TurnItem => {
  const base = {
    type: "user_message" as const,
    id: TurnItemId.make(`item:${input.messageId}`),
    threadId: ThreadId.make("thread:1"),
    runId: RunId.make("run:1"),
    messageId: MessageId.make(input.messageId),
    createdBy: "user" as const,
    creationSource: "web" as const,
    workflowScript: false,
    freshContext: false,
    inputIntent: input.inputIntent,
    text: input.text,
    attachments: [],
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
  };
  switch (input.source ?? "human") {
    case "guest":
      return {
        ...base,
        context: {
          version: 1,
          records: [],
          guest: {
            guestMessageId: GuestMessageId.make("guest:1"),
            name: "Guest",
            text: input.text,
          },
        },
      };
    case "agent":
      return { ...base, createdBy: "agent", creationSource: "mcp" };
    case "agent_thread":
      return { ...base, createdBy: "agent", senderThreadId: ThreadId.make("thread:agent") };
    case "scheduled":
      return { ...base, scheduledTaskId: ScheduledTaskId.make("task:1") };
    case "wake":
      return { ...base, notification: { source: { kind: "monitor" } } } as OrchestrationV2TurnItem;
    case "human":
      return base;
  }
};

describe("steer candidates for a turn", () => {
  it("keeps only steer and promoted_queued_to_steer items, never the delivered message", () => {
    const items = [
      userTurnItem({
        messageId: "message:start",
        text: "ultracode: audit",
        inputIntent: "turn_start",
      }),
      userTurnItem({
        messageId: "message:queued",
        text: "ultracode: queued",
        inputIntent: "queued_turn",
      }),
      userTurnItem({ messageId: "message:steer", text: "ultracode: steer", inputIntent: "steer" }),
      userTurnItem({
        messageId: "message:promoted",
        text: "ultracode: promoted",
        inputIntent: "promoted_queued_to_steer",
      }),
      userTurnItem({
        messageId: "message:steer",
        text: "ultracode: duplicate",
        inputIntent: "steer",
      }),
    ];
    const candidates = steerWorkflowPermissionCandidates({
      turnItems: items,
      providerMessageId: "message:steer",
    });
    expect(candidates.map((candidate) => candidate.text)).toEqual(["ultracode: promoted"]);
  });

  it("keeps a human steer's keyword licence across the continuation chain", () => {
    const candidates = steerWorkflowPermissionCandidates({
      turnItems: [
        userTurnItem({
          messageId: "message:steer",
          text: "ultracode: audit",
          inputIntent: "steer",
        }),
      ],
      providerMessageId: "message:retry",
    });
    expect(
      messageWorkflowPermission({
        // P77-L02：续跑投递的是一条无正文的人工消息，许可必须来自链上的 steer。
        message: { createdBy: "user", creationSource: "web", runId: "run:retry" },
        text: "",
        steer: candidates,
        ...enabled,
      }),
    ).toEqual({ granted: true, source: "keyword" });
  });

  it.each([
    ["a guest steer", "guest"],
    ["an agent steer sent through N9 tools", "agent"],
    ["an agent steer with senderThreadId", "agent_thread"],
    ["a scheduled steer", "scheduled"],
    ["a system wake steer", "wake"],
  ] as const)("never grants for %s", (_label, source) => {
    const steer = steerWorkflowPermissionCandidates({
      turnItems: [
        userTurnItem({
          messageId: "message:steer",
          text: "ultracode: audit",
          inputIntent: "steer",
          source,
        }),
      ],
      providerMessageId: "message:other",
    });
    expect(steer).toHaveLength(1);
    expect(
      messageWorkflowPermission({
        message: { createdBy: "user", creationSource: "web", runId: "run:1" },
        text: "plain request",
        steer,
        ...enabled,
      }),
    ).toBeUndefined();
  });
});

describe("continuation run chain", () => {
  const run = (
    id: string,
    links: { manual?: string; restart?: string } = {},
  ): ContinuationRunFields => ({
    id: RunId.make(id),
    ...(links.manual === undefined ? {} : { manualContinuationOfRunId: RunId.make(links.manual) }),
    ...(links.restart === undefined
      ? {}
      : { restartContinuationOfRunId: RunId.make(links.restart) }),
  });

  it("walks manual and restart links from nearest to farthest", () => {
    const runs = [
      run("run:1"),
      run("run:2", { restart: "run:1" }),
      run("run:3", { manual: "run:2" }),
      run("run:4", { manual: "run:3" }),
    ];
    expect(continuationRunIds(runs, runs[3]!)).toEqual([
      RunId.make("run:3"),
      RunId.make("run:2"),
      RunId.make("run:1"),
    ]);
  });

  it("stops at a cycle, a missing run, or no link at all", () => {
    const runs = [
      run("run:1", { manual: "run:2" }),
      run("run:2", { manual: "run:1" }),
      run("run:3", { manual: "run:404" }),
      run("run:4"),
    ];
    expect(continuationRunIds(runs, runs[0]!)).toEqual([RunId.make("run:2")]);
    expect(continuationRunIds(runs, runs[2]!)).toEqual([]);
    expect(continuationRunIds(runs, runs[3]!)).toEqual([]);
  });

  it("∀ link graphs: the chain is finite, excludes the current run and follows existing links", () => {
    const ids = ["run:1", "run:2", "run:3", "run:4"] as const;
    const link = fc.record({
      id: fc.constantFrom(...ids),
      manual: fc.option(fc.constantFrom(...ids), { nil: undefined }),
      restart: fc.option(fc.constantFrom(...ids), { nil: undefined }),
    });
    fc.assert(
      fc.property(
        fc.array(link, { maxLength: 4 }),
        fc.constantFrom(...ids),
        (entries, currentId) => {
          // One run per id; a later entry replaces an earlier one.
          const byId = new Map(entries.map((entry) => [entry.id, entry]));
          const runs = ids.map((id) => {
            const entry = byId.get(id);
            return run(id, {
              ...(entry?.manual === undefined ? {} : { manual: entry.manual }),
              ...(entry?.restart === undefined ? {} : { restart: entry.restart }),
            });
          });
          const current = runs.find((value) => value.id === currentId)!;
          const chain = continuationRunIds(runs, current);
          expect(new Set(chain).size).toBe(chain.length);
          expect(chain).not.toContain(current.id);
          // Every hop after the first exists and links the previous run.
          for (const [index, id] of chain.entries()) {
            const previous =
              index === 0 ? current : runs.find((value) => value.id === chain[index - 1])!;
            expect(runs.some((value) => value.id === id)).toBe(true);
            expect(
              previous.manualContinuationOfRunId === id ||
                previous.restartContinuationOfRunId === id,
            ).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

it("∀ turn item lists: only human steer items can grant a workflow permission", () => {
  const item = fc.record({
    messageId: fc.constantFrom("message:1", "message:2", "message:3", "message:4"),
    text: fc.constantFrom("ultracode: audit", "plain", "`ultracode:`"),
    intent: fc.constantFrom("turn_start", "queued_turn", "steer", "promoted_queued_to_steer"),
    source: fc.constantFrom("human", "guest", "agent", "scheduled"),
  });
  fc.assert(
    fc.property(
      fc.array(item, { maxLength: 8 }),
      fc.constantFrom("message:1", "message:2", "message:5"),
      fc.boolean(),
      (entries, providerMessageId, ultracode) => {
        const turnItems = entries.map((entry) =>
          userTurnItem({
            messageId: entry.messageId,
            text: entry.text,
            inputIntent: entry.intent,
            source: entry.source,
          }),
        );
        const steer = steerWorkflowPermissionCandidates({ turnItems, providerMessageId });
        const permission = messageWorkflowPermission({
          // 一条没有任何人工身份的重试/续跑消息：即使人工重试，也不能借用发起者身份。
          message: { createdBy: "agent", creationSource: "mcp", senderThreadId: "thread:agent" },
          text: "",
          steer,
          ...enabled,
          ultracode,
        });
        const eligible = steer.filter((candidate) => isHumanAuthoredMessage(candidate.message));
        const keywordEligible = eligible.some((candidate) => candidate.text === "ultracode: audit");
        // 每个候选都只能是两种 steer 意图之一，且绝不是本回合真正投递的消息；
        // 非人工来源即使拿到了候选位置，也绝不计入 eligible。
        for (const candidate of steer) {
          expect(
            candidate.message.inputIntent === "steer" ||
              candidate.message.inputIntent === "promoted_queued_to_steer",
          ).toBe(true);
        }
        expect(permission !== undefined).toBe(
          eligible.length > 0 && (ultracode || keywordEligible),
        );
        if (permission === undefined) return;
        expect(permission.source).toBe(ultracode ? "ultracode" : "keyword");
        expect(permission.granted).toBe(true);
      },
    ),
    { numRuns: 300 },
  );
});
