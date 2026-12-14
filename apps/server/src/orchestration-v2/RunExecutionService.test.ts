// 职责：RunExecutionService 的纯决策属性测试：appContext 投递、Prompted Resume 与斜杠命令路由。
// 边界：只验证导出的纯函数与注入替身会话；不启动 provider 进程，也不访问数据库或事件流。
// 不变量：显式 acceptsAppContext 声明优先于驱动名单；不支持 appContext 的驱动绝不丢弃 MCP/workflow 条目；
//           resume 仅在没有内联上下文时调用 resumeTurn；/compact 与无附件斜杠命令保持原始消息且不内联。
import { assert, describe, it } from "@effect/vitest";
import { MessageId, ProviderDriverKind } from "@t4tools/contracts";
import type * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";
import { escapeEnvelopeBody } from "@t4tools/harness-core/compaction";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as fc from "fast-check";

import {
  acceptsAppContext,
  NATIVE_APP_CONTEXT_DRIVERS,
  planAppContextDelivery,
  planRootTurnMessage,
  RESUME_PROMPT,
  rootTurnDispatch,
  runRootTurn,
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

type TurnMessage = ProviderAdapter.ProviderAdapterV2TurnMessage;

const messageOf = (text: string, attachments: TurnMessage["attachments"] = []): TurnMessage =>
  ({
    messageId: MessageId.make("message:inline"),
    text,
    attachments,
    createdBy: "user",
    creationSource: "server",
  }) as TurnMessage;

const turnInputOf = (
  message: TurnMessage,
  inlineContextLength?: number,
): ProviderAdapter.ProviderAdapterV2TurnInput =>
  ({
    message,
    ...(inlineContextLength === undefined ? {} : { inlineContextLength }),
  }) as unknown as ProviderAdapter.ProviderAdapterV2TurnInput;

const unsupportedError = (label: string): ProviderAdapter.ProviderAdapterV2Error =>
  new Error(label) as unknown as ProviderAdapter.ProviderAdapterV2Error;

interface SessionCalls {
  readonly start: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
  readonly resume: Array<ProviderAdapter.ProviderAdapterV2ResumeTurnInput>;
  readonly compact: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
}

const sessionOf = (
  options: {
    readonly startFailure?: ProviderAdapter.ProviderAdapterV2Error;
    readonly omitResume?: boolean;
    readonly omitCompact?: boolean;
  } = {},
): {
  readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly calls: SessionCalls;
} => {
  const calls: SessionCalls = { start: [], resume: [], compact: [] };
  const session = {
    driver: ProviderDriverKind.make("opencode"),
    startTurn: (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) => {
      calls.start.push(turnInput);
      return options.startFailure === undefined ? Effect.void : Effect.fail(options.startFailure);
    },
    ...(options.omitResume === true
      ? {}
      : {
          resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) => {
            calls.resume.push(input);
            return Effect.void;
          },
        }),
    ...(options.omitCompact === true
      ? {}
      : {
          compactThread: (input: ProviderAdapter.ProviderAdapterV2TurnInput) => {
            calls.compact.push(input);
            return Effect.void;
          },
        }),
  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  return { session, calls };
};

const inlineTextArb = fc
  .tuple(fc.constantFrom("<external_ctx>", "note", "中文😀"), fc.string({ maxLength: 40 }))
  .map(([head, tail]) => `${head}${tail}`);

const plainPromptTextArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant("") },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom("hello", "中", "note", "continue"), fc.string({ maxLength: 30 }))
      .map(([head, tail]) => `${head}${tail}`),
  },
);

const slashTextArb = fc.oneof(
  { weight: 1, arbitrary: fc.constantFrom("/compact", " /compact ", "/COMPACT") },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom("/review", " /run task", "\t/help"), fc.string({ maxLength: 12 }))
      .map(([head, tail]) => `${head}${tail}`),
  },
);

describe("RunExecutionService prompted resume and slash routing", () => {
  it("∀ resume+inline messages: empty text gets RESUME_PROMPT and every inline length matches", () => {
    let emptyCases = 0;
    let nonEmptyCases = 0;
    fc.assert(
      fc.property(plainPromptTextArb, inlineTextArb, (text, inlineText) => {
        if (text === "") emptyCases += 1;
        else nonEmptyCases += 1;
        const original = messageOf(text);
        const plan = planRootTurnMessage({ message: original, resume: true, inlineText });
        const requestText = text === "" ? RESUME_PROMPT : text;
        const expectedText = `${inlineText}\n\nUser message:\n${requestText}`;
        assert.strictEqual(plan.message.text, expectedText);
        assert.strictEqual(plan.message.messageId, original.messageId);
        assert.strictEqual(plan.message.attachments, original.attachments);
        assert.strictEqual(plan.inlineContextLength, expectedText.length - text.length);
        assert.isTrue(plan.inlineApplied);
        assert.isFalse(plan.compact);
        assert.isFalse(plan.slashCommand);
        if (text === "") assert.include(plan.message.text, RESUME_PROMPT);
        assert.strictEqual(
          rootTurnDispatch({ resume: true, inlineText, compact: plan.compact }),
          "start",
        );
      }),
      { numRuns: 200 },
    );
    assert.isAbove(emptyCases, 20);
    assert.isAbove(nonEmptyCases, 20);
  });

  it("∀ normal non-empty messages: inlineContextLength matches the inserted prefix", () => {
    const normalTextArb = fc
      .tuple(fc.constantFrom("normal", "中", "text", "follow-up"), fc.string({ maxLength: 40 }))
      .map(([head, tail]) => `${head}${tail}`);
    fc.assert(
      fc.property(normalTextArb, inlineTextArb, (text, inlineText) => {
        const original = messageOf(text);
        const plan = planRootTurnMessage({ message: original, resume: false, inlineText });
        const expectedText = `${inlineText}\n\nUser message:\n${text}`;
        assert.strictEqual(plan.message.text, expectedText);
        assert.strictEqual(plan.inlineContextLength, expectedText.length - text.length);
        assert.isTrue(plan.inlineApplied);
      }),
      { numRuns: 120 },
    );
  });

  it("∀ resume turns without inlineText: the original message stays untouched and resumeTurn is chosen", () => {
    let compactCases = 0;
    let nonCompactCases = 0;
    fc.assert(
      fc.property(slashTextArb, (text) => {
        const original = messageOf(text);
        const plan = planRootTurnMessage({
          message: original,
          resume: true,
          inlineText: undefined,
        });
        assert.strictEqual(plan.message, original);
        assert.isUndefined(plan.inlineContextLength);
        assert.isFalse(plan.inlineApplied);
        if (plan.compact) compactCases += 1;
        else nonCompactCases += 1;
        assert.strictEqual(
          rootTurnDispatch({ resume: true, inlineText: undefined, compact: plan.compact }),
          "resume",
        );
      }),
      { numRuns: 200 },
    );
    assert.isAbove(compactCases, 10);
    assert.isAbove(nonCompactCases, 20);
  });

  it("∀ slash commands and /compact: inline is skipped and dispatch stays unpolluted", () => {
    let compactCases = 0;
    let slashCases = 0;
    fc.assert(
      fc.property(slashTextArb, inlineTextArb, (text, inlineText) => {
        const original = messageOf(text);
        const plan = planRootTurnMessage({ message: original, resume: false, inlineText });
        const compact = text.trim().toLowerCase() === "/compact";
        assert.strictEqual(plan.compact, compact);
        assert.isTrue(plan.slashCommand);
        assert.isFalse(plan.inlineApplied);
        assert.strictEqual(plan.message, original);
        assert.isUndefined(plan.inlineContextLength);
        if (compact) compactCases += 1;
        else slashCases += 1;
        assert.strictEqual(
          rootTurnDispatch({ resume: false, inlineText, compact: plan.compact }),
          compact ? "compact" : "start",
        );
      }),
      { numRuns: 200 },
    );
    assert.isAbove(compactCases, 20);
    assert.isAbove(slashCases, 20);
  });

  it("keeps slash commands with attachments eligible for inline and records the wrapper length", () => {
    const attachment = { id: "attachment" } as unknown as TurnMessage["attachments"][number];
    const original = messageOf("/review", [attachment]);
    const inlineText = "<external_ctx>details</external_ctx>";
    const plan = planRootTurnMessage({ message: original, resume: false, inlineText });
    assert.isTrue(plan.inlineApplied);
    assert.isFalse(plan.compact);
    assert.isFalse(plan.slashCommand);
    assert.strictEqual(plan.message.text, `${inlineText}\n\nUser message:\n/review`);
    assert.strictEqual(plan.inlineContextLength, plan.message.text.length - original.text.length);
  });

  it("∀ dispatch inputs: only native resume without inline, compact, and prompted start are selected", () => {
    const dispatchCounts = { resume: 0, compact: 0, startFromResume: 0, plainStart: 0 };
    const inlineOrUndefined = fc.oneof(
      { weight: 1, arbitrary: fc.constant(undefined) },
      { weight: 1, arbitrary: inlineTextArb },
    );
    fc.assert(
      fc.property(fc.boolean(), inlineOrUndefined, fc.boolean(), (resume, inlineText, compact) => {
        const dispatch = rootTurnDispatch({ resume, inlineText, compact });
        const expected = resume
          ? inlineText === undefined
            ? "resume"
            : "start"
          : compact
            ? "compact"
            : "start";
        assert.strictEqual(dispatch, expected);
        if (resume && inlineText === undefined) dispatchCounts.resume += 1;
        else if (!resume && compact) dispatchCounts.compact += 1;
        else if (resume && inlineText !== undefined) dispatchCounts.startFromResume += 1;
        else dispatchCounts.plainStart += 1;
      }),
      { numRuns: 200 },
    );
    assert.isAbove(dispatchCounts.resume, 20);
    assert.isAbove(dispatchCounts.compact, 20);
    assert.isAbove(dispatchCounts.startFromResume, 20);
    assert.isAbove(dispatchCounts.plainStart, 20);
  });

  it.effect(
    "routes resume+inline through startTurn and recoverLostNativeSession with resume undefined",
    () =>
      Effect.gen(function* () {
        const inlineText = "<external_ctx>details</external_ctx>";
        const original = messageOf("");
        const plan = planRootTurnMessage({ message: original, resume: true, inlineText });
        const turnInput = turnInputOf(plan.message, plan.inlineContextLength);
        assert.isUndefined((turnInput as { readonly resume?: unknown }).resume);
        assert.isFalse("resume" in turnInput);
        assert.include(turnInput.message.text, RESUME_PROMPT);
        const failure = unsupportedError("lost native session");
        const { session, calls } = sessionOf({ startFailure: failure });
        const recovered = { id: "recovered-thread" } as never;
        const recoveredCalls: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const onRecoveredCalls: Array<unknown> = [];
        const exit = yield* Effect.exit(
          runRootTurn({
            session,
            turnInput,
            messageId: original.messageId,
            dispatch: rootTurnDispatch({ resume: true, inlineText, compact: plan.compact }),
            resumeUnsupported: () => unsupportedError("resume unsupported"),
            compactUnsupported: () => unsupportedError("compact unsupported"),
            recoverLostNativeSession: (input) =>
              Effect.sync(() => {
                recoveredCalls.push(input);
                return recovered as never;
              }),
            onRecovered: (thread) =>
              Effect.sync(() => {
                onRecoveredCalls.push(thread);
              }),
          }),
        );
        assert.isTrue(Exit.isSuccess(exit));
        assert.strictEqual(calls.start.length, 1);
        assert.strictEqual(calls.resume.length, 0);
        assert.strictEqual(calls.compact.length, 0);
        assert.strictEqual(recoveredCalls.length, 1);
        assert.strictEqual(recoveredCalls[0], turnInput);
        assert.deepStrictEqual(onRecoveredCalls, [recovered]);
        assert.strictEqual(calls.start[0], turnInput);
      }),
  );

  it.effect("fails with the original error when recovery declines the lost session", () =>
    Effect.gen(function* () {
      const inlineText = "<external_ctx>details</external_ctx>";
      const original = messageOf("continue this task");
      const plan = planRootTurnMessage({ message: original, resume: true, inlineText });
      const turnInput = turnInputOf(plan.message, plan.inlineContextLength);
      const failure = unsupportedError("lost native session");
      const { session, calls } = sessionOf({ startFailure: failure });
      const exit = yield* Effect.exit(
        runRootTurn({
          session,
          turnInput,
          messageId: original.messageId,
          dispatch: rootTurnDispatch({ resume: true, inlineText, compact: plan.compact }),
          resumeUnsupported: () => unsupportedError("resume unsupported"),
          compactUnsupported: () => unsupportedError("compact unsupported"),
          recoverLostNativeSession: () => Effect.undefined,
          onRecovered: () => Effect.die("recovery must not be accepted"),
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.strictEqual(calls.start.length, 1);
      assert.strictEqual(calls.resume.length, 0);
      assert.strictEqual(calls.compact.length, 0);
    }),
  );

  it.effect(
    "routes resume without inlineText through resumeTurn and enforces native resume support",
    () =>
      Effect.gen(function* () {
        const original = messageOf("plain continuation");
        const plan = planRootTurnMessage({
          message: original,
          resume: true,
          inlineText: undefined,
        });
        const turnInput = turnInputOf(plan.message);
        const { session, calls } = sessionOf();
        const exit = yield* Effect.exit(
          runRootTurn({
            session,
            turnInput,
            messageId: original.messageId,
            dispatch: rootTurnDispatch({
              resume: true,
              inlineText: undefined,
              compact: plan.compact,
            }),
            resumeUnsupported: () => unsupportedError("resume unsupported"),
            compactUnsupported: () => unsupportedError("compact unsupported"),
          }),
        );
        assert.isTrue(Exit.isSuccess(exit));
        assert.strictEqual(calls.resume.length, 1);
        assert.strictEqual(calls.resume[0]?.messageId, original.messageId);
        assert.strictEqual((calls.resume[0] as { readonly message?: unknown }).message, undefined);
        assert.isUndefined((calls.resume[0] as { readonly resume?: unknown }).resume);
        assert.strictEqual(calls.start.length, 0);
        assert.strictEqual(calls.compact.length, 0);

        const unsupported = unsupportedError("native resume unavailable");
        const withoutResume = sessionOf({ omitResume: true });
        const failed = yield* Effect.exit(
          runRootTurn({
            session: withoutResume.session,
            turnInput,
            messageId: original.messageId,
            dispatch: "resume",
            resumeUnsupported: () => unsupported,
            compactUnsupported: () => unsupportedError("compact unsupported"),
          }),
        );
        assert.isTrue(Exit.isFailure(failed));
        assert.strictEqual(withoutResume.calls.start.length, 0);
      }),
  );

  it.effect("keeps /compact and slash commands free of inline pollution", () =>
    Effect.gen(function* () {
      const inlineText = "<external_ctx>details</external_ctx>";
      const compactMessage = messageOf("/compact");
      const compactPlan = planRootTurnMessage({
        message: compactMessage,
        resume: false,
        inlineText,
      });
      assert.strictEqual(compactPlan.message, compactMessage);
      const compactInput = turnInputOf(compactPlan.message, compactPlan.inlineContextLength);
      const compactSession = sessionOf();
      const compactExit = yield* Effect.exit(
        runRootTurn({
          session: compactSession.session,
          turnInput: compactInput,
          messageId: compactMessage.messageId,
          dispatch: rootTurnDispatch({ resume: false, inlineText, compact: compactPlan.compact }),
          resumeUnsupported: () => unsupportedError("resume unsupported"),
          compactUnsupported: () => unsupportedError("compact unsupported"),
        }),
      );
      assert.isTrue(Exit.isSuccess(compactExit));
      assert.strictEqual(compactSession.calls.compact.length, 1);
      assert.strictEqual(compactSession.calls.compact[0]?.message, compactMessage);
      assert.isUndefined(compactSession.calls.compact[0]?.inlineContextLength);
      assert.strictEqual(compactSession.calls.start.length, 0);
      assert.strictEqual(compactSession.calls.resume.length, 0);

      const slashMessage = messageOf(" /review task ");
      const slashPlan = planRootTurnMessage({
        message: slashMessage,
        resume: false,
        inlineText,
      });
      assert.strictEqual(slashPlan.message, slashMessage);
      const slashInput = turnInputOf(slashPlan.message, slashPlan.inlineContextLength);
      const slashSession = sessionOf();
      const slashExit = yield* Effect.exit(
        runRootTurn({
          session: slashSession.session,
          turnInput: slashInput,
          messageId: slashMessage.messageId,
          dispatch: rootTurnDispatch({ resume: false, inlineText, compact: slashPlan.compact }),
          resumeUnsupported: () => unsupportedError("resume unsupported"),
          compactUnsupported: () => unsupportedError("compact unsupported"),
        }),
      );
      assert.isTrue(Exit.isSuccess(slashExit));
      assert.strictEqual(slashSession.calls.start.length, 1);
      assert.strictEqual(slashSession.calls.start[0]?.message, slashMessage);
      assert.isUndefined(slashSession.calls.start[0]?.inlineContextLength);
      assert.strictEqual(slashSession.calls.compact.length, 0);
      assert.strictEqual(slashSession.calls.resume.length, 0);
    }),
  );

  it.effect(
    "∀ prompted resumes: startTurn carries the inline prompt and recovery sees the same input",
    () =>
      Effect.gen(function* () {
        let emptyCases = 0;
        let nonEmptyCases = 0;
        const samples = fc.sample(fc.tuple(plainPromptTextArb, inlineTextArb), {
          numRuns: 100,
          seed: 0x4d32_9a01,
        });
        for (const [text, inlineText] of samples) {
          if (text === "") emptyCases += 1;
          else nonEmptyCases += 1;
          const original = messageOf(text);
          const plan = planRootTurnMessage({ message: original, resume: true, inlineText });
          const turnInput = turnInputOf(plan.message, plan.inlineContextLength);
          const failure = unsupportedError("lost native session");
          const { session, calls } = sessionOf({ startFailure: failure });
          const recoveredCalls: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
          const exit = yield* Effect.exit(
            runRootTurn({
              session,
              turnInput,
              messageId: original.messageId,
              dispatch: rootTurnDispatch({ resume: true, inlineText, compact: plan.compact }),
              resumeUnsupported: () => unsupportedError("resume unsupported"),
              compactUnsupported: () => unsupportedError("compact unsupported"),
              recoverLostNativeSession: (input) => {
                recoveredCalls.push(input);
                return Effect.succeed({ id: "recovered" } as never);
              },
              onRecovered: () => Effect.void,
            }),
          );
          assert.isTrue(Exit.isSuccess(exit));
          assert.strictEqual(calls.start.length, 1);
          assert.strictEqual(calls.resume.length, 0);
          assert.strictEqual(calls.compact.length, 0);
          assert.strictEqual(recoveredCalls.length, 1);
          assert.strictEqual(recoveredCalls[0], turnInput);
          assert.isUndefined((turnInput as { readonly resume?: unknown }).resume);
          const expectedRequest = text === "" ? RESUME_PROMPT : text;
          assert.strictEqual(
            turnInput.message.text,
            `${inlineText}\n\nUser message:\n${expectedRequest}`,
          );
          assert.strictEqual(
            turnInput.inlineContextLength,
            turnInput.message.text.length - original.text.length,
          );
        }
        assert.isAbove(emptyCases, 10);
        assert.isAbove(nonEmptyCases, 10);
      }),
  );
});
