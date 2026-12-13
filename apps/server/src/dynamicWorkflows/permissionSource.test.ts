// 职责：I35 的来源过滤测试：每种非人类来源都不置位；Labs 与关键词开关关闭时同样不置位。
// 边界：只测来源判定与许可合成；正文解析的代码围栏规则在 permission.test.ts 与 shared 选择器测试里。
// 不变量：只有 createdBy=user、来自 web/mobile、带 run 且无任何投递标记的消息能携带许可。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  isHumanAuthoredMessage,
  messageWorkflowPermission,
  messagesWorkflowPermission,
  ultracodeOptionSelected,
  workflowMessageSource,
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
      name: "a message dispatched through T4's tools",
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
