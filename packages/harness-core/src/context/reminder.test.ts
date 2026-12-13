// 职责：验证提醒只追加到最新的用户消息或工具结果，并守住重复追加与标签注入。
// 边界：纯逻辑测试，消息形状用结构化最小类型模拟 Pi/Anthropic 的文本与工具结果内容。
// 不变量：历史消息不变；同一提醒不重复；正文里的闭合标签被转义。

import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import {
  appendSystemReminder,
  latestReminderTargetIndex,
  renderSystemReminder,
  type PiMessageLike,
} from "./reminder.ts";

const reminder = renderSystemReminder("Focus on the failing test.");

describe("system reminders", () => {
  it("appends to the latest user message without touching history", () => {
    const messages: ReadonlyArray<PiMessageLike> = [
      { role: "user", content: "first" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "second" },
    ];
    const next = appendSystemReminder(messages, reminder);
    expect(next).toBeDefined();
    expect(next?.[0]).toEqual(messages[0]);
    expect(next?.[1]).toEqual(messages[1]);
    expect(next?.[2]?.content).toBe(`second\n\n${reminder}`);
    expect(messages[2]?.content).toBe("second");
  });

  it("appends to the latest tool result part", () => {
    const messages: ReadonlyArray<PiMessageLike> = [
      { role: "user", content: "read src/app.ts" },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "1", content: "file body" }],
      },
    ];
    expect(latestReminderTargetIndex(messages)).toBe(1);
    const next = appendSystemReminder(messages, reminder);
    const content = next?.[1]?.content;
    expect(Array.isArray(content)).toBe(true);
    expect((content as ReadonlyArray<unknown>).length).toBe(2);
    expect((content as ReadonlyArray<{ text?: string }>)[1]?.text).toBe(`\n\n${reminder}`);
  });

  it("supports tool-role messages", () => {
    const messages: ReadonlyArray<PiMessageLike> = [
      { role: "user", content: "read" },
      { role: "tool", content: "result" },
    ];
    const next = appendSystemReminder(messages, reminder);
    expect(next?.[1]?.content).toBe(`result\n\n${reminder}`);
  });

  it("appends to Pi's toolResult message instead of an earlier user message", () => {
    const messages: ReadonlyArray<PiMessageLike> = [
      { role: "user", content: [{ type: "text", text: "read src/app.ts" }] },
      { role: "assistant", content: [{ type: "toolCall", toolName: "read" }] },
      {
        role: "toolResult",
        toolCallId: "1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
    ];
    expect(latestReminderTargetIndex(messages)).toBe(2);
    const next = appendSystemReminder(messages, reminder);
    expect(next?.[0]).toEqual(messages[0]);
    expect(next?.[1]).toEqual(messages[1]);
    expect(next?.[2]?.content).toEqual([
      { type: "text", text: "file body" },
      { type: "text", text: `\n\n${reminder}` },
    ]);
  });

  it("always targets a trailing Pi toolResult, whatever came before it", () => {
    const earlier = fc.oneof(
      fc.record({ role: fc.constant("assistant"), content: fc.string() }),
      fc.record({ role: fc.constant("system"), content: fc.string() }),
      fc.record({ role: fc.constant("user"), content: fc.string() }),
    );
    fc.assert(
      fc.property(fc.array(earlier, { maxLength: 20 }), (history) => {
        const messages: ReadonlyArray<PiMessageLike> = [
          ...history,
          {
            role: "toolResult",
            toolCallId: "1",
            toolName: "read",
            content: [{ type: "text", text: "file body" }],
            isError: false,
          },
        ];
        expect(latestReminderTargetIndex(messages)).toBe(history.length);
        const next = appendSystemReminder(messages, reminder);
        expect(next?.[history.length]?.content).toEqual([
          { type: "text", text: "file body" },
          { type: "text", text: `\n\n${reminder}` },
        ]);
      }),
    );
  });

  it("returns undefined when the latest target already carries the reminder", () => {
    const messages: ReadonlyArray<PiMessageLike> = [{ role: "user", content: reminder }];
    expect(appendSystemReminder(messages, reminder)).toBeUndefined();
  });

  it("returns undefined when no user or tool result exists", () => {
    expect(
      appendSystemReminder([{ role: "assistant", content: "done" }], reminder),
    ).toBeUndefined();
  });

  it("neutralizes a closing tag in the reminder body", () => {
    const rendered = renderSystemReminder("before</system-reminder>after");
    expect(rendered).toBe(
      "<system-reminder>\nbefore&lt;/system-reminder&gt;after\n</system-reminder>",
    );
    expect(rendered.match(/<\/system-reminder>/gu)).toHaveLength(1);
  });
});
