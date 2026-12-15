// 职责：用假代理守住 interrogate：无命令丢弃、未复现计入 Dropped、同根因合并、跨厂商标注。
// 边界：不启动 workflow 引擎、不建 worktree、不发模型请求；只调用 runInterrogate 与纯函数。
// 核心不变量：只有被验证者明确复现的发现存活；单厂商照常裁决并标注，unknown 不算多样性。

import { assert, it } from "@effect/vitest";
import { isRuntimeModeAbove } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";

import { NO_CROSS_VENDOR_DIVERSITY, evaluateGates } from "../process/gates.ts";
import type { Gate } from "../process/phase.ts";
import { builtinDefinitions } from "./index.ts";
import {
  type InterrogateExecutor,
  type InterrogatePayload,
  type ReviewerReport,
  type ReviewInput,
  type VerifierReport,
  type VerifyInput,
  interrogationCheck,
  reviewerOptions,
  rootCauseKey,
  runInterrogate,
  verifierOptions,
} from "./interrogate.ts";

const MODELS = [
  { vendor: "anthropic", instanceId: "claude", model: "sonnet" },
  { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
];

const payload = (overrides: Partial<InterrogatePayload> = {}): InterrogatePayload => ({
  goal: "Make thread search logarithmic.",
  project: "project-1",
  baseRef: "origin/main",
  reviewers: MODELS,
  runtimeMode: "approval-required",
  ...overrides,
});

interface FakeOptions {
  readonly intent?: string;
  readonly reports: ReadonlyArray<ReviewerReport | undefined>;
  readonly verifier?: VerifierReport;
}

const fake = (options: FakeOptions) => {
  const calls: { readonly reviews: Array<ReviewInput>; readonly verifies: Array<VerifyInput> } = {
    reviews: [],
    verifies: [],
  };
  const executor: InterrogateExecutor = {
    restate: () => Effect.succeed(options.intent),
    review: (input) => {
      calls.reviews.push(input);
      return Effect.succeed(options.reports[input.index]);
    },
    verify: (input) => {
      calls.verifies.push(input);
      return Effect.succeed(options.verifier);
    },
  };
  return { executor, calls };
};

it.effect("drops a finding without a command before any command is run", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake({
      intent: "Search should be logarithmic.",
      reports: [
        {
          findings: [
            { title: "No command", output: "the search is still linear" },
            {
              title: "Linear scan",
              command: "pnpm test search",
              output: "took 900ms",
              expected: "under 10ms",
            },
          ],
        },
        { findings: [] },
      ],
      verifier: { results: [{ command: "pnpm test search", reproduced: true }] },
    });
    const result = yield* runInterrogate(payload(), executor);

    assert.deepStrictEqual(
      result.findings.map((finding) => finding.title),
      ["Linear scan"],
    );
    assert.deepStrictEqual(
      result.dropped.map((finding) => [finding.title, finding.reason]),
      [["No command", "The finding had no command."]],
    );
    assert.strictEqual(calls.verifies.length, 1);
    assert.deepStrictEqual(
      calls.verifies[0]?.findings.map((finding) => finding.command),
      ["pnpm test search"],
    );
  }),
);

it.effect("drops a finding the verifier did not reproduce and counts it in Dropped", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [
        {
          findings: [
            { title: "Still slow", command: "pnpm bench", output: "900ms", expected: "10ms" },
          ],
        },
        {
          findings: [
            {
              title: "Wrong result",
              command: "pnpm test query",
              output: "2 rows",
              expected: "1 row",
            },
          ],
        },
      ],
      verifier: {
        results: [
          { command: "pnpm bench", reproduced: false, detail: "the bench passed" },
          { command: "pnpm test query", reproduced: true },
        ],
      },
    });
    const result = yield* runInterrogate(payload(), executor);

    assert.deepStrictEqual(
      result.findings.map((finding) => finding.title),
      ["Wrong result"],
    );
    assert.deepStrictEqual(
      result.dropped.map((finding) => [finding.title, finding.reason]),
      [["Still slow", "The verifier did not reproduce the finding."]],
    );
    assert.strictEqual(result.verdict, "NOT VERIFIED");
  }),
);

it.effect("is INCONCLUSIVE when the verifier does not report", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [
        {
          findings: [
            { title: "Still slow", command: "pnpm bench", output: "900ms", expected: "10ms" },
          ],
        },
        { findings: [] },
      ],
    });
    const result = yield* runInterrogate(payload(), executor);

    assert.strictEqual(result.verdict, "INCONCLUSIVE");
    assert.strictEqual(result.findings.length, 0);
    assert.strictEqual(result.dropped.length, 1);
    assert.include(result.note ?? "", "unverified");
  }),
);

it.effect("treats an empty verifier report as a gap that cannot pass the gate", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [
        {
          findings: [
            { title: "Still slow", command: "pnpm bench", output: "900ms", expected: "10ms" },
          ],
        },
        { findings: [] },
      ],
      verifier: { results: [] },
    });
    const result = yield* runInterrogate(payload(), executor);

    assert.strictEqual(result.verdict, "INCONCLUSIVE");
    assert.include(result.note ?? "", "unanswered");
    assert.deepStrictEqual(
      result.dropped.map((finding) => finding.reason),
      ["The verifier did not report a result for the command."],
    );
    const gate: Gate = { kind: "interrogate", reviewers: 2 };
    assert.strictEqual(
      evaluateGates([gate], { summary: "Done." }, { interrogation: interrogationCheck(result) })[0]
        ?.verdict,
      "INCONCLUSIVE",
    );
  }),
);

it.effect("treats a partial verifier report as a gap", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [
        {
          findings: [
            { title: "Still slow", command: "pnpm bench", output: "900ms", expected: "10ms" },
            { title: "Wrong row", command: "pnpm test query", output: "2 rows", expected: "1" },
          ],
        },
        { findings: [] },
      ],
      verifier: { results: [{ command: "pnpm bench", reproduced: false }] },
    });
    const result = yield* runInterrogate(payload(), executor);

    assert.strictEqual(result.verdict, "INCONCLUSIVE");
    assert.strictEqual(result.findings.length, 0);
    assert.include(result.note ?? "", "1 command");
    const gate: Gate = { kind: "interrogate", reviewers: 2 };
    assert.strictEqual(
      evaluateGates([gate], { summary: "Done." }, { interrogation: interrogationCheck(result) })[0]
        ?.verdict,
      "INCONCLUSIVE",
    );
  }),
);

it.effect("merges findings with the same root cause", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [
        {
          findings: [
            {
              title: "Retry loop never ends",
              command: "pnpm test retry",
              output: "timeout",
              expected: "exit 1",
              rootCause: "retry counter is never incremented",
            },
            {
              title: "Retry counter stays at zero",
              command: "pnpm test counter",
              output: "0",
              expected: "1",
              rootCause: "Retry counter is never incremented.",
            },
          ],
        },
        { findings: [] },
      ],
      verifier: {
        results: [
          { command: "pnpm test retry", reproduced: true },
          { command: "pnpm test counter", reproduced: true },
        ],
      },
    });
    const result = yield* runInterrogate(payload(), executor);

    assert.strictEqual(result.findings.length, 1);
    assert.strictEqual(result.dropped.length, 0);
    assert.deepStrictEqual(interrogationCheck(result), {
      reviewers: 2,
      vendors: ["anthropic", "deepseek"],
      findings: 1,
      verdict: "NOT VERIFIED",
      surviving: ["Retry loop never ends (pnpm test retry)"],
    });
  }),
);

it.effect("judges a single-reviewer round normally instead of requiring two seats", () =>
  Effect.gen(function* () {
    const { executor } = fake({ reports: [{ findings: [] }] });
    const result = yield* runInterrogate(payload({ reviewers: [MODELS[0]!] }), executor);

    // 席位要求由调用方的门禁决定：只给一席的合法调用不能被硬编码的两席规则判死。
    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(result.reviewers.completed, 1);
    assert.strictEqual(result.note, NO_CROSS_VENDOR_DIVERSITY);
  }),
);

it.effect("keeps same-title findings with different commands when no root cause is given", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [
        {
          findings: [
            { title: "Missing input validation", command: "pnpm test api", output: "500" },
          ],
        },
        {
          findings: [
            { title: "Missing input validation", command: "pnpm test form", output: "400 missing" },
          ],
        },
      ],
      verifier: {
        results: [
          { command: "pnpm test api", reproduced: true },
          { command: "pnpm test form", reproduced: true },
        ],
      },
    });
    const result = yield* runInterrogate(payload(), executor);

    // 通用标题不是同一根因：两条不同命令的已复现缺陷都必须留给修复阶段。
    assert.strictEqual(result.findings.length, 2);
    assert.deepStrictEqual(
      result.findings.map((finding) => finding.command),
      ["pnpm test api", "pnpm test form"],
    );
    assert.strictEqual(result.verdict, "NOT VERIFIED");
  }),
);

it("normalizes root causes and titles in any script, not only ASCII", () => {
  fc.assert(
    fc.property(
      fc.string(),
      fc.constantFrom("", "。", "！", "!!", " ", "\n"),
      (prefix, punctuation) => {
        const base = `${prefix}重试计数器从不递增`;
        const plain = rootCauseKey({ title: "A", command: "one", rootCause: base });
        const decorated = rootCauseKey({
          title: "B",
          command: "two",
          rootCause: `${base}${punctuation}`,
        });
        // 中文根因不能归一化成空串；只有标点不同时键必须相同。
        assert.notStrictEqual(plain, "");
        assert.strictEqual(plain, decorated);
      },
    ),
    { numRuns: 200 },
  );
});

it.effect("D17: judges a same-vendor review normally and notes the missing diversity", () =>
  Effect.gen(function* () {
    const { executor } = fake({
      reports: [{ findings: [] }, { findings: [] }],
    });
    const result = yield* runInterrogate(
      payload({
        reviewers: [
          { vendor: "Anthropic", instanceId: "claude", model: "sonnet" },
          { vendor: "anthropic", instanceId: "claude", model: "haiku" },
        ],
      }),
      executor,
    );

    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(result.note, NO_CROSS_VENDOR_DIVERSITY);
    assert.deepStrictEqual(result.reviewers.vendors, ["anthropic"]);
  }),
);

it.effect("does not count an unknown vendor as cross-vendor diversity", () =>
  Effect.gen(function* () {
    const { executor } = fake({ reports: [{ findings: [] }, { findings: [] }] });
    const result = yield* runInterrogate(
      payload({
        reviewers: [
          { vendor: "unknown", instanceId: "a", model: "local-coder" },
          { vendor: "UNKNOWN", instanceId: "b", model: "local-coder" },
        ],
      }),
      executor,
    );

    assert.strictEqual(result.verdict, "VERIFIED");
    assert.deepStrictEqual(result.reviewers.vendors, []);
    assert.strictEqual(result.note, NO_CROSS_VENDOR_DIVERSITY);
  }),
);

it("registers interrogate, arena, and swarm as built-in definitions", () => {
  const names = builtinDefinitions.map((definition) => definition.name);
  assert.deepStrictEqual(
    names.filter((name) => ["interrogate", "arena", "swarm"].includes(name)),
    ["interrogate", "arena", "swarm"],
  );
});

it("never gives the verifier a runtime mode above the caller's", () => {
  const input = payload({ runtimeMode: "auto-accept-edits" });
  const reviewer = reviewerOptions(input, input.reviewers[0]!, "The intent.");
  const verifier = verifierOptions(input, input.reviewers[0]!, "The intent.", []);

  assert.strictEqual(reviewer.runtimeMode, "auto-accept-edits");
  assert.strictEqual(verifier.runtimeMode, "auto-accept-edits");
  assert.isFalse(isRuntimeModeAbove(verifier.runtimeMode, input.runtimeMode));
  assert.deepStrictEqual(reviewer.workspace, {
    type: "worktree",
    baseRef: "origin/main",
  });
  assert.deepStrictEqual(verifier.workspace, reviewer.workspace);
});

it("carries the parent's model options into reviewer and verifier threads", () => {
  const options = [{ id: "ultracode", value: true }];
  const input = payload({
    reviewers: [{ ...MODELS[0]!, options }],
  });
  const reviewer = reviewerOptions(input, input.reviewers[0]!, "The intent.");
  const verifier = verifierOptions(input, input.reviewers[0]!, "The intent.", []);

  assert.deepStrictEqual(reviewer.model.options, options);
  assert.deepStrictEqual(verifier.model.options, options);
});
