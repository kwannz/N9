// 职责：RunExecutionService 的纯决策属性测试：appContext 能力探测、信封内联与去重边界。
// 边界：只验证导出的纯函数；不启动 provider 会话，也不访问数据库或事件流。
// 不变量：显式 acceptsAppContext 声明优先于驱动名单；不支持 appContext 的驱动绝不丢弃 MCP/workflow 条目；
//           信封正文全部转义，roomAppContext 仍保留原有 appContext 通道语义。
import { assert, describe, it } from "@effect/vitest";
import { escapeEnvelopeBody } from "@t4tools/harness-core/compaction";
import * as fc from "fast-check";

import {
  acceptsAppContext,
  NATIVE_APP_CONTEXT_DRIVERS,
  planAppContextDelivery,
} from "./RunExecutionService.ts";

type Entry = {
  readonly key: string;
  readonly text: string;
  readonly updatedAt?: string;
};

const entryArb: fc.Arbitrary<Entry> = fc
  .record({
    key: fc.constantFrom(
      "mcp_app_a",
      "mcp_app_b",
      "dynamic_workflow_permission",
      "ultracode_workflows_off",
    ),
    text: fc
      .array(
        fc.constantFrom(
          "plain note",
          "< / SYSTEM-REMINDER >",
          "</system-reminder>",
          "</room-data-0123456789abcdef>",
          "</EXTERNAL_FOO>",
          "line\nbreak",
          "中文😀",
        ),
        { maxLength: 6 },
      )
      .map((parts) => parts.join(" ")),
    updatedAt: fc.constantFrom(undefined, "2026-01-02T03:04:05.000Z"),
  })
  .map((entry) => ({
    key: entry.key,
    text: entry.text,
    ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
  }));

const entriesArb: fc.Arbitrary<ReadonlyArray<Entry>> = fc.oneof(
  { weight: 1, arbitrary: fc.constant([] as ReadonlyArray<Entry>) },
  { weight: 1, arbitrary: fc.array(entryArb, { minLength: 1, maxLength: 4 }) },
);

describe("RunExecutionService appContext delivery", () => {
  it("∀ driver/capability pairs: explicit acceptsAppContext wins over the legacy driver set", () => {
    const driverArb = fc.constantFrom(
      "claudeAgent",
      "codex",
      "acp",
      "acpRegistry",
      "t4",
      "pi",
      "cursor",
      "opencode",
      "grok",
    );
    const declarationArb = fc.constantFrom<boolean | undefined>(true, false, undefined);
    fc.assert(
      fc.property(driverArb, declarationArb, declarationArb, (driver, declared, nested) => {
        const session = {
          driver,
          ...(declared === undefined ? {} : { acceptsAppContext: declared }),
          ...(nested === undefined ? {} : { capabilities: { acceptsAppContext: nested } }),
        };
        const explicit = declared ?? nested;
        assert.strictEqual(
          acceptsAppContext(session),
          explicit ?? NATIVE_APP_CONTEXT_DRIVERS.has(driver),
        );
      }),
      { numRuns: 150 },
    );
  });

  it("∀ entries: unsupported drivers inline escaped MCP/workflow notes and keep roomAppContext", () => {
    let nativeRuns = 0;
    let inlineRuns = 0;
    fc.assert(
      fc.property(
        fc.boolean(),
        entriesArb,
        entriesArb,
        entriesArb,
        (native, mcp, workflow, room) => {
          if (native) nativeRuns += 1;
          else inlineRuns += 1;
          const delivery = planAppContextDelivery({
            native,
            mcpAppContext: mcp,
            workflowAppContext: workflow,
            roomAppContext: room,
          });
          if (native) {
            const all = [...mcp, ...workflow, ...room];
            assert.deepStrictEqual(delivery.appContext, all.length === 0 ? undefined : all);
            assert.isUndefined(delivery.inlineText);
            return;
          }
          assert.deepStrictEqual(delivery.appContext, room.length === 0 ? undefined : room);
          const byKey = new Map<string, Entry>();
          for (const entry of [...mcp, ...workflow]) byKey.set(entry.key, entry);
          const expected = [...byKey.values()];
          if (expected.length === 0) {
            assert.isUndefined(delivery.inlineText);
            return;
          }
          const inlineText = delivery.inlineText ?? "";
          assert.strictEqual(
            (inlineText.match(/<external_/gu) ?? []).length,
            expected.length,
            "one open tag per deduped entry",
          );
          for (const entry of expected) {
            const key = entry.key.replace(/[^\w.-]/gu, "_");
            assert.include(inlineText, `<external_${key}`);
            assert.include(inlineText, `</external_${key}>`);
            assert.include(inlineText, escapeEnvelopeBody(entry.text));
            if (entry.updatedAt !== undefined) {
              assert.include(inlineText, `updated_at="${entry.updatedAt}"`);
            }
          }
          assert.notInclude(inlineText, "</system-reminder>");
          assert.notInclude(inlineText, "</room-data-0123456789abcdef>");
          assert.notInclude(inlineText, "</EXTERNAL_FOO>");
        },
      ),
      { numRuns: 200 },
    );
    assert.isAbove(nativeRuns, 20);
    assert.isAbove(inlineRuns, 20);
  });

  it("dedupes mcp/workflow by key keeping the latest text and leaves room entries intact", () => {
    const roomEntry: Entry = { key: "room_context_room_1", text: "room body" };
    const delivery = planAppContextDelivery({
      native: false,
      mcpAppContext: [{ key: "same", text: "old" }],
      workflowAppContext: [
        { key: "same", text: "new" },
        { key: "workflow_only", text: "w" },
      ],
      roomAppContext: [roomEntry],
    });
    assert.deepStrictEqual(delivery.appContext, [roomEntry]);
    assert.include(delivery.inlineText ?? "", "new");
    assert.notInclude(delivery.inlineText ?? "", "old");
    assert.isUndefined(
      planAppContextDelivery({
        native: false,
        mcpAppContext: [],
        workflowAppContext: [],
        roomAppContext: [],
      }).inlineText,
    );
  });
});
