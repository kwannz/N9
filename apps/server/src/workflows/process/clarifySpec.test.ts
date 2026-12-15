// 职责：守住需求澄清与规格确认状态机：探查、单步追问、修订回退、批准落盘/入库、取消停止与 slug 清洗。
// 边界：纯状态机测试与假执行器；不触真实文件系统、模型或存储。
// 核心不变量：非空工作区先探查；无跳过出口；取消/超时以 WorkflowStop 退出且不产生副作用；slug 安全幂等。

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import type { AskAnswer, AskChoice } from "../workflowAgent.ts";
import { WorkflowStop } from "../workflow.ts";
import {
  type ApprovedSpec,
  CUSTOM_CLARIFY_CHOICE,
  type ClarificationResult,
  type ClarifySpecExecutor,
  formatSpecConfirmationMarkdown,
  runClarifySpec,
  sanitizeSpecSlug,
} from "./clarifySpec.ts";

// oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- fast-check owns the async property loop; the clarify state machine is pure injected effects.
const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

type ConfirmChoice = "approve" | "revise" | "cancel";

interface AskCall {
  readonly name: string;
  readonly input: {
    readonly title: string;
    readonly body: string;
    readonly choices: ReadonlyArray<AskChoice<string>>;
  };
}

interface ConfirmCall {
  readonly name: string;
  readonly input: {
    readonly title: string;
    readonly specMarkdown: string;
    readonly slug: string;
    readonly choices: ReadonlyArray<AskChoice<ConfirmChoice>>;
  };
}

const scriptExecutor = (options: {
  readonly workspaceSummary?: string;
  readonly evaluations: ReadonlyArray<ClarificationResult>;
  readonly askAnswers?: ReadonlyArray<Option.Option<AskAnswer<string>>>;
  readonly confirmAnswers?: ReadonlyArray<Option.Option<AskAnswer<ConfirmChoice>>>;
}) => {
  const calls = {
    explores: [] as Array<{ readonly workspaceRoot: string; readonly task: string }>,
    evaluations: [] as Array<Parameters<ClarifySpecExecutor["evaluateClarification"]>[0]>,
    asks: [] as AskCall[],
    confirms: [] as ConfirmCall[],
    writes: [] as Array<Parameters<ClarifySpecExecutor["writeSpecToWorkspace"]>[0]>,
    saves: [] as ApprovedSpec[],
    journals: [] as Array<{ readonly name: string; readonly value: unknown }>,
  };
  let evaluationIndex = 0;
  let askIndex = 0;
  let confirmIndex = 0;

  const executor: ClarifySpecExecutor = {
    exploreWorkspace: (input) => {
      calls.explores.push(input);
      return Effect.succeed(options.workspaceSummary ?? "");
    },
    evaluateClarification: (input) => {
      calls.evaluations.push(input);
      const next = options.evaluations[Math.min(evaluationIndex, options.evaluations.length - 1)];
      evaluationIndex += 1;
      if (next === undefined) return Effect.die("evaluation script is empty");
      return Effect.succeed(next);
    },
    askQuestion: (name, input) => {
      calls.asks.push({ name, input });
      const next = options.askAnswers?.[askIndex] ?? Option.none<AskAnswer<string>>();
      askIndex += 1;
      return Effect.succeed(next);
    },
    confirmSpec: (name, input) => {
      calls.confirms.push({ name, input });
      const next =
        options.confirmAnswers?.[confirmIndex] ?? Option.none<AskAnswer<ConfirmChoice>>();
      confirmIndex += 1;
      return Effect.succeed(next);
    },
    writeSpecToWorkspace: (input) => {
      calls.writes.push(input);
      return Effect.void;
    },
    saveSpecToStore: (spec) => {
      calls.saves.push(spec);
      return Effect.void;
    },
    journal: (name, value) => {
      calls.journals.push({ name, value });
      return Effect.void;
    },
  };
  return { executor, calls };
};

describe("clarify spec state machine", () => {
  effectIt.effect("explores, asks multiple single-step questions, revises and approves", () =>
    Effect.gen(function* () {
      const readyOne: ClarificationResult = {
        status: "ready",
        slug: " Billing / Spec! ",
        title: "Billing spec",
        specMarkdown: "# Billing",
        proposedScripts: [{ id: "test", command: "pnpm test" }],
      };
      const readyTwo: ClarificationResult = {
        status: "ready",
        slug: " Billing / Spec! ",
        title: "Billing spec v2",
        specMarkdown: "# Billing v2",
        proposedScripts: [{ id: "test", command: "pnpm test" }],
      };
      const { executor, calls } = scriptExecutor({
        workspaceSummary: "A TypeScript monorepo with checkout routes.",
        evaluations: [
          {
            status: "ask",
            question: "Which database should billing use?",
            recommendedChoice: "Postgres",
            otherChoices: ["SQLite", "(Recommended) Postgres"],
            rationale: "Billing needs relational reporting.",
          },
          {
            status: "ask",
            question: "How should users authenticate?",
            recommendedChoice: "Session cookies",
            otherChoices: ["JWT"],
            rationale: "Existing app already uses cookie sessions.",
          },
          readyOne,
          readyTwo,
        ],
        askAnswers: [
          Option.some({
            choice: "(Recommended) Postgres",
            reason: "Need joins for reports.",
          }),
          Option.some({
            choice: CUSTOM_CLARIFY_CHOICE,
            reason: "Use OAuth via the existing identity provider.",
          }),
        ],
        confirmAnswers: [
          Option.some({ choice: "revise", reason: "Add retry and idempotency details." }),
          Option.some({ choice: "approve" }),
        ],
      });

      const approved = yield* runClarifySpec(
        {
          task: "Build the billing module",
          workspaceRoot: "/work/repo",
          clarifierModel: { instanceId: "claude", model: "clarifier-a" },
        },
        executor,
      );

      expect(calls.explores).toEqual([
        { workspaceRoot: "/work/repo", task: "Build the billing module" },
      ]);
      expect(calls.evaluations[0]).toMatchObject({
        task: "Build the billing module",
        workspaceSummary: "A TypeScript monorepo with checkout routes.",
        qaHistory: [],
        round: 0,
        clarifierModel: { instanceId: "claude", model: "clarifier-a" },
      });
      expect(calls.evaluations[1]).toMatchObject({
        round: 1,
        qaHistory: [
          {
            question: "Which database should billing use?",
            answer: "(Recommended) Postgres",
            reason: "Need joins for reports.",
          },
        ],
      });
      expect(calls.evaluations[2]).toMatchObject({ round: 2 });
      expect(calls.evaluations[3]).toMatchObject({
        round: 2,
        qaHistory: [
          {
            question: "Which database should billing use?",
            answer: "(Recommended) Postgres",
            reason: "Need joins for reports.",
          },
          {
            question: "How should users authenticate?",
            answer: "Use OAuth via the existing identity provider.",
            reason: "Use OAuth via the existing identity provider.",
          },
          { question: "Spec confirmation 1", answer: "Add retry and idempotency details." },
        ],
      });

      expect(calls.asks.map((call) => call.name)).toEqual(["clarify/1", "clarify/2"]);
      const firstAsk = calls.asks[0];
      expect(firstAsk?.input.title).toBe("Which database should billing use?");
      expect(firstAsk?.input.body).toContain("Billing needs relational reporting.");
      expect(firstAsk?.input.choices.map((choice) => choice.value)).toEqual([
        "(Recommended) Postgres",
        "SQLite",
        CUSTOM_CLARIFY_CHOICE,
      ]);
      expect(firstAsk?.input.choices[0]).toEqual({ value: "(Recommended) Postgres" });
      expect(firstAsk?.input.choices.at(-1)).toMatchObject({
        value: CUSTOM_CLARIFY_CHOICE,
        requireReason: true,
      });
      expect(firstAsk?.input.choices.at(-1)?.description?.length).toBeGreaterThan(0);
      expect(firstAsk?.input.choices.some((choice) => /skip/iu.test(choice.value))).toBe(false);

      expect(calls.confirms.map((call) => call.name)).toEqual(["confirm/spec/1", "confirm/spec/2"]);
      expect(calls.confirms[0]?.input).toMatchObject({
        title: "Billing spec",
        specMarkdown: "# Billing\n\n## Proposed Verification Scripts\n\n- `test`: `pnpm test`",
        slug: " Billing / Spec! ",
      });
      expect(calls.confirms[0]?.input.choices.map((choice) => choice.value)).toEqual([
        "approve",
        "revise",
        "cancel",
      ]);
      expect(calls.confirms[0]?.input.choices[1]).toMatchObject({
        value: "revise",
        requireReason: true,
      });

      expect(calls.writes).toEqual([
        {
          workspaceRoot: "/work/repo",
          slug: "billing-spec",
          specPath: "docs/spec/billing-spec.md",
          specMarkdown: "# Billing v2",
          writeToDisk: true,
        },
      ]);
      expect(calls.saves).toEqual([approved]);
      expect(approved).toEqual({
        slug: "billing-spec",
        title: "Billing spec v2",
        specMarkdown: "# Billing v2",
        specPath: "docs/spec/billing-spec.md",
        proposedScripts: [{ id: "test", command: "pnpm test" }],
        rounds: 2,
        qaHistory: [
          {
            question: "Which database should billing use?",
            answer: "(Recommended) Postgres",
            reason: "Need joins for reports.",
          },
          {
            question: "How should users authenticate?",
            answer: "Use OAuth via the existing identity provider.",
            reason: "Use OAuth via the existing identity provider.",
          },
          {
            question: "Spec confirmation 1",
            answer: "Add retry and idempotency details.",
            reason: "Add retry and idempotency details.",
          },
        ],
      });
      expect(calls.journals.map((entry) => entry.name)).toEqual([
        "clarify/explore",
        "clarify/answer/1",
        "clarify/answer/2",
        "clarify/revise/1",
        "clarify/approved",
      ]);
    }),
  );

  effectIt.effect(
    "keeps journal keys unique across arbitrary clarification and revision rounds",
    () =>
      Effect.gen(function* () {
        const cases = fc.sample(
          fc.record({
            asks: fc.integer({ min: 0, max: 6 }),
            revises: fc.integer({ min: 0, max: 6 }),
          }),
          { numRuns: 30 },
        );
        for (const { asks, revises } of cases) {
          const ask: ClarificationResult = {
            status: "ask",
            question: "Which target?",
            recommendedChoice: "CLI",
            otherChoices: ["Web"],
            rationale: "Need a surface.",
          };
          const ready: ClarificationResult = {
            status: "ready",
            slug: "rounds-spec",
            title: "Rounds spec",
            specMarkdown: "# Rounds",
          };
          const { executor, calls } = scriptExecutor({
            evaluations: [
              ...Array.from({ length: asks }, () => ask),
              ...Array.from({ length: revises + 1 }, () => ready),
            ],
            askAnswers: Array.from({ length: asks }, () =>
              Option.some({ choice: "(Recommended) CLI" }),
            ),
            confirmAnswers: [
              ...Array.from({ length: revises }, () =>
                Option.some<AskAnswer<ConfirmChoice>>({
                  choice: "revise",
                  reason: "Tighten the acceptance criteria.",
                }),
              ),
              Option.some<AskAnswer<ConfirmChoice>>({ choice: "approve" }),
            ],
          });

          yield* runClarifySpec({ task: "Build a CLI", workspaceRoot: "/work/repo" }, executor);

          const names = calls.journals.map((entry) => entry.name);
          expect(new Set(names).size, JSON.stringify({ asks, revises })).toBe(names.length);
          expect(names).toContain("clarify/approved");
          for (let round = 1; round <= asks; round += 1) {
            expect(names).toContain(`clarify/answer/${round}`);
          }
          for (let confirmCount = 1; confirmCount <= revises; confirmCount += 1) {
            expect(names).toContain(`clarify/revise/${confirmCount}`);
          }
        }
      }),
  );

  effectIt.effect("skips workspace exploration for an empty directory and honors writeToDisk", () =>
    Effect.gen(function* () {
      const { executor, calls } = scriptExecutor({
        evaluations: [
          {
            status: "ask",
            question: "What should the project be called?",
            recommendedChoice: "billing",
            otherChoices: [],
            rationale: "Start from 0 to 1.",
          },
          {
            status: "ready",
            slug: "Billing 2!!",
            title: "Billing",
            specMarkdown: "# Billing v2",
          },
        ],
        askAnswers: [Option.some({ choice: "(Recommended) billing" })],
        confirmAnswers: [Option.some({ choice: "approve" })],
      });

      const approved = yield* runClarifySpec(
        {
          task: "Build billing from scratch",
          workspaceRoot: "/work/empty",
          workspaceEmpty: true,
          writeToDisk: false,
          clarifierModel: { instanceId: "claude", model: "clarifier-a" },
        },
        executor,
      );

      expect(calls.explores).toEqual([]);
      expect(calls.evaluations[0]).toMatchObject({
        workspaceSummary: undefined,
        round: 0,
        clarifierModel: { instanceId: "claude", model: "clarifier-a" },
      });
      expect(calls.asks[0]?.name).toBe("clarify/1");
      expect(calls.writes).toEqual([
        {
          workspaceRoot: "/work/empty",
          slug: "billing-2",
          specPath: "docs/spec/billing-2.md",
          specMarkdown: "# Billing v2",
          writeToDisk: false,
        },
      ]);
      expect(approved).toMatchObject({
        slug: "billing-2",
        specPath: "docs/spec/billing-2.md",
        rounds: 1,
        proposedScripts: [],
      });
    }),
  );

  effectIt.effect("defaults writeToDisk to false when there is no workspace root", () =>
    Effect.gen(function* () {
      const { executor, calls } = scriptExecutor({
        evaluations: [
          {
            status: "ready",
            slug: "Quick Spec",
            title: "Quick spec",
            specMarkdown: "# Quick",
          },
        ],
        confirmAnswers: [Option.some({ choice: "approve" })],
      });
      const approved = yield* runClarifySpec({ task: "Sketch a quick spec" }, executor);
      expect(calls.explores).toEqual([]);
      expect(calls.evaluations[0]).toMatchObject({ workspaceSummary: undefined, round: 0 });
      expect(calls.writes[0]).toMatchObject({
        workspaceRoot: undefined,
        slug: "quick-spec",
        writeToDisk: false,
      });
      expect(approved.rounds).toBe(0);
      expect(approved.qaHistory).toEqual([]);
    }),
  );

  effectIt.effect("stops with WorkflowStop when confirmation is cancelled or unanswered", () =>
    Effect.gen(function* () {
      const ready: ClarificationResult = {
        status: "ready",
        slug: "billing",
        title: "Billing",
        specMarkdown: "# Billing",
      };
      const scenarios = [
        {
          confirmAnswers: [Option.some({ choice: "cancel" as const })],
          reason: "cancel",
        },
        {
          confirmAnswers: [Option.none<AskAnswer<ConfirmChoice>>()],
          reason: "confirmation",
        },
      ];
      for (const scenario of scenarios) {
        const { executor, calls } = scriptExecutor({
          evaluations: [ready],
          confirmAnswers: scenario.confirmAnswers,
        });
        const failure = yield* Effect.flip(
          runClarifySpec({ task: "Build billing", workspaceRoot: "/work/repo" }, executor),
        );
        expect(failure).toBeInstanceOf(WorkflowStop);
        expect(failure.reason.toLowerCase()).toContain(scenario.reason);
        expect(calls.writes).toEqual([]);
        expect(calls.saves).toEqual([]);
      }
    }),
  );

  effectIt.effect("stops with WorkflowStop when a clarification question times out", () =>
    Effect.gen(function* () {
      const { executor, calls } = scriptExecutor({
        evaluations: [
          {
            status: "ask",
            question: "Which database?",
            recommendedChoice: "Postgres",
            otherChoices: ["SQLite"],
            rationale: "Need persistence.",
          },
        ],
        askAnswers: [Option.none<AskAnswer<string>>()],
      });
      const failure = yield* Effect.flip(
        runClarifySpec({ task: "Build billing", workspaceRoot: "/work/repo" }, executor),
      );
      expect(failure).toBeInstanceOf(WorkflowStop);
      expect(failure.reason.toLowerCase()).toContain("clarification");
      expect(calls.writes).toEqual([]);
      expect(calls.saves).toEqual([]);
    }),
  );

  effectIt.effect("propagates evaluateClarification's typed WorkflowStop", () =>
    Effect.gen(function* () {
      const { executor, calls } = scriptExecutor({ evaluations: [] });
      const failing: ClarifySpecExecutor = {
        ...executor,
        evaluateClarification: () =>
          Effect.fail(
            new WorkflowStop({ reason: "Clarification evaluation failed: provider down." }),
          ),
      };
      const failure = yield* Effect.flip(
        runClarifySpec({ task: "Build billing", workspaceRoot: "/work/repo" }, failing),
      );
      expect(failure._tag).toBe("WorkflowStop");
      expect(failure.reason).toContain("provider down");
      expect(calls.asks).toEqual([]);
      expect(calls.writes).toEqual([]);
      expect(calls.saves).toEqual([]);
    }),
  );
});

describe("formatSpecConfirmationMarkdown", () => {
  it("appends the proposed scripts section deterministically and trims trailing whitespace", () => {
    expect(formatSpecConfirmationMarkdown("# Spec  \n\n", [])).toBe(
      "# Spec\n\n## Proposed Verification Scripts\n\n_None_",
    );
    expect(
      formatSpecConfirmationMarkdown("# Spec", [
        { id: "test", command: "pnpm test" },
        { id: "lint", command: "pnpm lint" },
      ]),
    ).toBe(
      "# Spec\n\n## Proposed Verification Scripts\n\n- `test`: `pnpm test`\n- `lint`: `pnpm lint`",
    );
  });

  it("shows scripts in confirmation while writing and storing the clean spec", () => {
    const clean = "# Billing\n\nClean body.  \n";
    const scripts = [{ id: "test", command: "pnpm test" }];
    const formatted = formatSpecConfirmationMarkdown(clean, scripts);
    expect(formatted).toContain("## Proposed Verification Scripts");
    expect(formatted).toContain("- `test`: `pnpm test`");
    expect(formatted).not.toBe(clean);
    expect(formatted.startsWith(clean.trimEnd())).toBe(true);
  });

  it("∀ specs and scripts: every script is listed once and the clean spec is preserved in writes", async () => {
    const scriptArb = fc.record({
      id: fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/u),
      command: fc.string({ minLength: 1, maxLength: 40 }).filter((value) => !value.includes("`")),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 120 }),
        fc.uniqueArray(scriptArb, { selector: (script) => script.id, maxLength: 6 }),
        async (specMarkdown, proposedScripts) => {
          const confirmation = formatSpecConfirmationMarkdown(specMarkdown, proposedScripts);
          expect(confirmation.startsWith(specMarkdown.trimEnd())).toBe(true);
          expect(confirmation).toContain("## Proposed Verification Scripts");
          if (proposedScripts.length === 0) {
            expect(confirmation.endsWith("_None_")).toBe(true);
          } else {
            for (const script of proposedScripts) {
              expect(confirmation).toContain(`- \`${script.id}\`: \`${script.command}\``);
            }
          }
          const { executor, calls } = scriptExecutor({
            evaluations: [
              {
                status: "ready",
                slug: "property-spec",
                title: "Property spec",
                specMarkdown,
                proposedScripts,
              },
            ],
            confirmAnswers: [Option.some({ choice: "approve" })],
          });
          const approved = await runEffect(runClarifySpec({ task: "Build it" }, executor));
          expect(calls.confirms[0]?.input.specMarkdown).toBe(confirmation);
          expect(calls.writes[0]?.specMarkdown).toBe(specMarkdown);
          expect(calls.saves[0]?.specMarkdown).toBe(specMarkdown);
          expect(approved.specMarkdown).toBe(specMarkdown);
        },
      ),
      { numRuns: 60, seed: 0x51a7_0510 },
    );
  });
});

describe("sanitizeSpecSlug", () => {
  it("normalizes paths, unicode, punctuation, empty and long inputs", () => {
    expect(sanitizeSpecSlug("../etc/passwd")).toBe("etc-passwd");
    expect(sanitizeSpecSlug("C:\\Users\\Spec")).toBe("c-users-spec");
    expect(sanitizeSpecSlug("///")).toBe("spec");
    expect(sanitizeSpecSlug("")).toBe("spec");
    expect(sanitizeSpecSlug("Hello, World! 2026")).toBe("hello-world-2026");
    expect(sanitizeSpecSlug("中文 / Spec 🚀")).toBe("spec");
    expect(sanitizeSpecSlug(`${"a".repeat(63)}-b`)).toBe("a".repeat(63));
    expect(sanitizeSpecSlug("A".repeat(200))).toBe("a".repeat(64));
  });

  it("is safe, bounded and idempotent for arbitrary input", () => {
    const dangerous = fc
      .array(
        fc.constantFrom("a", "Z", "0", "/", "\\", ".", "-", "_", " ", "é", "中", "🚀", "\n", ".."),
        { maxLength: 120 },
      )
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          dangerous,
          fc.constantFrom("../etc/passwd", "C:\\Users\\Spec", "/", "///", "...", "a/b/../c"),
        ),
        (raw) => {
          const slug = sanitizeSpecSlug(raw);
          expect(slug.length).toBeGreaterThanOrEqual(1);
          expect(slug.length).toBeLessThanOrEqual(64);
          expect(slug).toMatch(/^[a-z0-9-]+$/u);
          expect(slug).not.toContain("..");
          expect(slug).not.toContain("/");
          expect(slug).not.toContain("\\");
          expect(sanitizeSpecSlug(slug)).toBe(slug);
        },
      ),
      { numRuns: 250 },
    );
  });
});
