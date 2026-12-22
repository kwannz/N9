// 职责：验证单步推理档位降档策略的全部规则分支、异常回退与全称不变量。
// 边界：纯单测与 fast-check 属性测试；不启动 Pi 或访问网络。
// 不变量：任意输入下永不升档、lockEffort/"none" 原样透传、结果满足幂等性且包含非空 Witness。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_RETRIEVAL_TOOLS,
  EFFORT_RANK,
  computeStepReasoningEffort,
  type ReasoningEffortLevel,
  type StepReasoningEffortInput,
} from "./stepReasoningEffort.ts";

const ALL_EFFORTS: ReadonlyArray<ReasoningEffortLevel> = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "max",
];

const NON_NONE_EFFORTS: ReadonlyArray<ReasoningEffortLevel> = [
  "minimal",
  "low",
  "medium",
  "high",
  "max",
];

const DEPTHS = ["L1", "L2", "L3"] as const;
const DEFAULT_TOOL_LIST = [...DEFAULT_RETRIEVAL_TOOLS];

const effortArb = fc.constantFrom(...ALL_EFFORTS);
const depthArb = fc.option(fc.constantFrom(...DEPTHS), { nil: undefined });
const toolNameArb = fc.oneof(
  fc.constantFrom(...DEFAULT_TOOL_LIST),
  fc.constantFrom("bash", "edit", "write", "apply_patch", "", "   "),
  fc.string({ maxLength: 16 }),
);
const toolListArb = fc.option(fc.array(toolNameArb, { maxLength: 6 }), { nil: undefined });
const retrievalOverrideArb = fc.option(
  fc.oneof(
    fc.array(fc.oneof(fc.constantFrom(...DEFAULT_TOOL_LIST), fc.string({ maxLength: 12 })), {
      maxLength: 8,
    }),
    fc
      .array(fc.oneof(fc.constantFrom(...DEFAULT_TOOL_LIST), fc.string({ maxLength: 12 })), {
        maxLength: 8,
      })
      .map((items) => new Set(items)),
  ),
  { nil: undefined },
);

const inputArb: fc.Arbitrary<StepReasoningEffortInput> = fc.record({
  requestedEffort: effortArb,
  step: fc.option(fc.integer({ min: -2, max: 10 }), { nil: undefined }),
  depth: depthArb,
  allowWeb: fc.option(fc.boolean(), { nil: undefined }),
  hasImages: fc.option(fc.boolean(), { nil: undefined }),
  hasImageScanPending: fc.option(fc.boolean(), { nil: undefined }),
  hasSubagentReport: fc.option(fc.boolean(), { nil: undefined }),
  lockEffort: fc.option(fc.boolean(), { nil: undefined }),
  lastStepToolNames: toolListArb,
  retrievalTools: retrievalOverrideArb,
});

describe("EFFORT_RANK", () => {
  it("orders effort levels strictly from none to max", () => {
    const ranks = ALL_EFFORTS.map((level) => EFFORT_RANK[level]);
    expect(ranks).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe("computeStepReasoningEffort branches and witnesses", () => {
  it("preserves requestedEffort when requestedEffort is none", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "none",
        step: 1,
        depth: "L1",
        allowWeb: true,
        hasImages: false,
        hasImageScanPending: true,
        hasSubagentReport: true,
        lastStepToolNames: ["read"],
      }),
    ).toBe("none");
  });

  it("preserves requestedEffort when lockEffort is true", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "max",
        lockEffort: true,
        step: 1,
        depth: "L1",
        allowWeb: true,
        hasImages: false,
        hasImageScanPending: true,
        hasSubagentReport: true,
        lastStepToolNames: ["read"],
      }),
    ).toBe("max");
  });

  it("caps effort above low when hasImageScanPending is true", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "max",
        hasImageScanPending: true,
        hasSubagentReport: true,
      }),
    ).toBe("low");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "minimal",
        hasImageScanPending: true,
      }),
    ).toBe("minimal");
  });

  it("caps effort to medium when hasSubagentReport is true and precedes allowWeb", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        hasSubagentReport: true,
        step: 1,
        allowWeb: true,
        hasImages: false,
      }),
    ).toBe("medium");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "low",
        hasSubagentReport: true,
      }),
    ).toBe("low");
  });

  it("caps step 1 web-only turns without images to low", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        step: 1,
        allowWeb: true,
        hasImages: false,
      }),
    ).toBe("low");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "medium",
        step: 1,
        allowWeb: true,
      }),
    ).toBe("low");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        step: 1,
        allowWeb: true,
        hasImages: true,
      }),
    ).toBe("high");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        step: 2,
        allowWeb: true,
        hasImages: false,
      }),
    ).toBe("high");
  });

  it.each([
    ["L1", "high", ["read", "grep"], "low"],
    ["L2", "high", ["search", "fetch"], "medium"],
    ["L3", "max", ["web_search", "crawlSinglePage"], "medium"],
    [undefined, "high", ["list", "glob", "find"], "medium"],
    ["L1", "minimal", ["crawl", "crawlMultiPages"], "minimal"],
  ] as const)(
    "handles pure retrieval step for depth=%s requested=%s tools=%j -> %s",
    (depth, requestedEffort, lastStepToolNames, expected) => {
      expect(
        computeStepReasoningEffort({
          requestedEffort,
          depth,
          lastStepToolNames,
        }),
      ).toBe(expected);
    },
  );

  it("supports overriding retrievalTools with an array or set", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        depth: "L1",
        lastStepToolNames: ["custom_lookup"],
        retrievalTools: ["custom_lookup"],
      }),
    ).toBe("low");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        depth: "L1",
        lastStepToolNames: ["read"],
        retrievalTools: new Set(["custom_lookup"]),
      }),
    ).toBe("high");
  });

  it.each([
    ["empty list", []],
    ["mixed write tool", ["read", "bash"]],
    ["empty tool name", ["read", ""]],
    ["whitespace tool name", ["   "]],
    ["malformed tool name", ["read", null as unknown as string]],
    ["malformed tool array", "read" as unknown as ReadonlyArray<string>],
  ] as const)("falls back to requestedEffort for invalid tools (%s)", (_label, tools) => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        depth: "L1",
        lastStepToolNames: tools,
      }),
    ).toBe("high");
  });

  it("falls back to requestedEffort when retrievalTools override is empty or malformed", () => {
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        depth: "L1",
        lastStepToolNames: ["read"],
        retrievalTools: [],
      }),
    ).toBe("high");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        depth: "L1",
        lastStepToolNames: ["read"],
        retrievalTools: new Set<string>(),
      }),
    ).toBe("high");
    expect(
      computeStepReasoningEffort({
        requestedEffort: "high",
        depth: "L1",
        lastStepToolNames: ["read"],
        retrievalTools: "read" as unknown as ReadonlySet<string>,
      }),
    ).toBe("high");
  });

  it("falls back safely when requestedEffort is an unknown runtime value", () => {
    const unknownEffort = "turbo" as unknown as ReasoningEffortLevel;
    expect(
      computeStepReasoningEffort({
        requestedEffort: unknownEffort,
        hasImageScanPending: true,
      }),
    ).toBe(unknownEffort);
  });
});

describe("computeStepReasoningEffort properties", () => {
  it("never escalates effort across arbitrary inputs (with non-vacuous downgrade witness)", () => {
    let sawDowngrade = false;
    fc.assert(
      fc.property(inputArb, (input) => {
        const result = computeStepReasoningEffort(input);
        expect(EFFORT_RANK[result]).toBeLessThanOrEqual(EFFORT_RANK[input.requestedEffort]);
        if (EFFORT_RANK[result] < EFFORT_RANK[input.requestedEffort]) {
          sawDowngrade = true;
        }
      }),
      { numRuns: 500 },
    );
    expect(sawDowngrade).toBe(true);
  });

  it("always returns none when requestedEffort is none", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        expect(computeStepReasoningEffort({ ...input, requestedEffort: "none" })).toBe("none");
      }),
      { numRuns: 300 },
    );
  });

  it("always returns requestedEffort unchanged when lockEffort is true", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        expect(computeStepReasoningEffort({ ...input, lockEffort: true })).toBe(
          input.requestedEffort,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("is idempotent when re-applied with its own output", () => {
    let sawStrictDowngrade = false;
    fc.assert(
      fc.property(inputArb, (input) => {
        const first = computeStepReasoningEffort(input);
        const second = computeStepReasoningEffort({ ...input, requestedEffort: first });
        expect(second).toBe(first);
        if (first !== input.requestedEffort) {
          sawStrictDowngrade = true;
        }
      }),
      { numRuns: 500 },
    );
    expect(sawStrictDowngrade).toBe(true);
  });

  it("never returns none for non-none requestedEffort", () => {
    fc.assert(
      fc.property(inputArb, fc.constantFrom(...NON_NONE_EFFORTS), (input, requestedEffort) => {
        expect(computeStepReasoningEffort({ ...input, requestedEffort })).not.toBe("none");
      }),
      { numRuns: 300 },
    );
  });
});
