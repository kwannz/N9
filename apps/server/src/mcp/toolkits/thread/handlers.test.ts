import { expect, it } from "@effect/vitest";
import { MessageId, type OrchestrationV2ThreadProjection, RunId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";

import { preserveHumanConsent, refuseHumanConsentPick } from "../../delegatedTaskModes.ts";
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
