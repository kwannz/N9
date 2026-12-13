import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ThreadProjection,
  type ProviderOptionSelection,
  RunId,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as fc from "fast-check";

import {
  preserveHumanConsent,
  refuseHumanConsentPick,
  ultracodeConsentSelection,
  withUltracodeConsentAlias,
} from "../../delegatedTaskModes.ts";
import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it.effect("refuses an agent-driven consent option change but allows repeating the held value", () =>
  Effect.gen(function* () {
    const ultracode = [{ id: "ultracode", value: true }];
    const failure = yield* Effect.flip(refuseHumanConsentPick({ picked: ultracode, held: [] }));
    expect(failure.message).toContain("person's consent");
    // Turning a held value off is also a change only a person may make.
    const turnedOff = yield* Effect.flip(
      refuseHumanConsentPick({ picked: [{ id: "ultracode", value: false }], held: ultracode }),
    );
    expect(turnedOff.code).toBe("runtime_mode_escalation_denied");
    yield* refuseHumanConsentPick({ picked: ultracode, held: ultracode });
    yield* refuseHumanConsentPick({ picked: [{ id: "effort", value: "high" }], held: [] });
  }),
);

it("keeps a held consent option when a configure call omits it", () => {
  const held = [
    { id: "ultracode", value: true },
    { id: "effort", value: "high" },
  ];
  expect(preserveHumanConsent([{ id: "effort", value: "low" }], held)).toEqual([
    { id: "effort", value: "low" },
    { id: "ultracode", value: true },
  ]);
  // Naming the option is the agent's (rejected) change path, not an omission we silently undo.
  expect(preserveHumanConsent([{ id: "ultracode", value: false }], held)).toEqual([
    { id: "ultracode", value: false },
  ]);
  expect(preserveHumanConsent(undefined, held)).toEqual([{ id: "ultracode", value: true }]);
  expect(preserveHumanConsent([{ id: "effort", value: "low" }], undefined)).toEqual([
    { id: "effort", value: "low" },
  ]);
});

const IDS = ["ultracode", "effort", "thinking", "fastMode"] as const;
const VALUES = ["ultracode", "xhigh", "high", true, false] as const;
const selections = (): fc.Arbitrary<ReadonlyArray<ProviderOptionSelection>> =>
  fc.uniqueArray(
    fc.record({
      id: fc.constantFrom(...IDS),
      value: fc.constantFrom(...VALUES),
    }),
    { maxLength: 4, selector: (selection) => selection.id },
  );

/** 归一化后真正携带许可的选择：`ultracode: true`（旧档位别名算同一条许可）。 */
const consentValues = (options: ReadonlyArray<ProviderOptionSelection>): ReadonlyArray<unknown> =>
  (withUltracodeConsentAlias(options) ?? [])
    .filter((selection) => selection.id === "ultracode")
    .map((selection) => selection.value);

// P53：守卫的全称规约——代理当且仅当能逐项重复线程已持有的许可时才通过；旧档位别名与新开关
// 在比较前必须归一成同一条许可，否则换拼写就能自己置位。
it.effect("P53: the consent guard passes exactly when every picked consent is held", () =>
  Effect.gen(function* () {
    const cases = fc.sample(fc.record({ picked: selections(), held: selections() }), {
      numRuns: 200,
      seed: 0x8c41_2fa6,
    });
    for (const { picked, held } of cases) {
      const pickedConsent = consentValues(picked);
      const heldConsent = consentValues(held);
      const allowed = pickedConsent.every((value) => heldConsent.includes(value));
      const outcome = yield* Effect.exit(refuseHumanConsentPick({ picked, held }));
      expect(Exit.isSuccess(outcome), JSON.stringify({ picked, held })).toBe(allowed);
    }
  }),
);

it.effect("P53: the old effort alias is one consent, not a way around the guard", () =>
  Effect.gen(function* () {
    const alias: ReadonlyArray<ProviderOptionSelection> = [{ id: "effort", value: "ultracode" }];
    const toggle: ReadonlyArray<ProviderOptionSelection> = [{ id: "ultracode", value: true }];
    const forged = yield* Effect.exit(refuseHumanConsentPick({ picked: alias, held: [] }));
    expect(Exit.isFailure(forged)).toBe(true);
    for (const held of [alias, toggle]) {
      const repeated = yield* Effect.exit(refuseHumanConsentPick({ picked: alias, held }));
      expect(Exit.isSuccess(repeated)).toBe(true);
    }
    // 显式布尔开关优先：别名与 false 同时出现时仍然是在关掉许可。
    const turnedOff = yield* Effect.exit(
      refuseHumanConsentPick({
        picked: [...alias, { id: "ultracode", value: false }],
        held: toggle,
      }),
    );
    expect(Exit.isFailure(turnedOff)).toBe(true);
  }),
);

it("P53: normalization is idempotent and leaves other selections alone", () => {
  fc.assert(
    fc.property(selections(), (options) => {
      const normalized = withUltracodeConsentAlias(options) ?? [];
      expect(withUltracodeConsentAlias(normalized)).toEqual(normalized);
      for (const selection of options) {
        if (selection.id !== "effort") {
          expect(normalized).toContainEqual(selection);
        }
      }
      // 旧档位别名必须被认成许可；显式 false 不算。
      const carriesConsent = normalized.some(
        (selection) => selection.id === "ultracode" && selection.value === true,
      );
      expect(ultracodeConsentSelection(options) !== undefined).toBe(carriesConsent);
    }),
    { numRuns: 150, seed: 0x1f7e_56b0 },
  );
});

it("P53: an agent's configure call cannot drop or invent the person's consent", () => {
  fc.assert(
    fc.property(selections(), selections(), (picked, held) => {
      const preserved = preserveHumanConsent(picked, held);
      const consent = ultracodeConsentSelection(held);
      const named = (withUltracodeConsentAlias(picked) ?? []).some(
        (selection) => selection.id === consent?.id,
      );
      if (consent === undefined || named) {
        // 没提 consent 也没有可保留的许可时原样返回；显式命名时是代理的（被拒）改动路径。
        expect(preserved).toBe(picked);
        return;
      }
      expect(preserved).toContainEqual({ id: "ultracode", value: true });
      // 除了补上的许可，代理给的其它选项一个不丢。
      for (const selection of picked) {
        expect(preserved).toContainEqual(selection);
      }
    }),
    { numRuns: 150, seed: 0x63b9_0d41 },
  );
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});
