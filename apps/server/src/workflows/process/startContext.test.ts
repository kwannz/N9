// 职责：守住流程启动载荷的服务端补齐：项目、模式、分支、脚本、任务、更强模型与检出；
// 以及缺失线程壳时 fail-closed、客户端伪造字段一律覆盖。
// 边界：纯函数与假查找测试，不查库、不启动引擎。
// 不变量：非流程原样返回；读不到线程壳拒绝启动；服务端拥有的字段永远覆盖客户端值。

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  enrichProcessStart,
  ProcessStartRefused,
  type ProcessStartLookup,
  reviewerVendor,
} from "./startGuards.ts";
import {
  supportsDedicatedPlanMode,
  withProcessStartFields,
  withServerReviewers,
  withServerUltracode,
} from "./startContext.ts";
import { ULTRACODE_WORKFLOWS_OFF_NOTICE } from "./ultracode.ts";

// oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each start-context sample is a pure injected effect.
const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const input = (workflow = "process-bug-fix", threadId: unknown = "thread-1") => ({
  workflow,
  payload: { thread: { threadId } },
  idempotencyKey: "key-1",
});

const shell = {
  projectId: "project-1",
  runtimeMode: "approval-required" as const,
  branch: "fix/rate-limit",
};

const scripts = [
  { id: "script-a", command: "pnpm lint", icon: "lint" as const },
  { id: "script-test", command: "pnpm test", icon: "test" as const },
];

describe("process start context", () => {
  it("leaves other workflows and missing threads alone", () => {
    expect(withProcessStartFields(input("release"), shell, { scripts })).toEqual(input("release"));
    const withoutThreadId = { ...input("process-bug-fix"), payload: { thread: {} } };
    expect(withProcessStartFields(withoutThreadId, shell, { scripts })).toEqual(withoutThreadId);
    expect(withProcessStartFields(input(), null, { scripts })).toEqual(input());
  });

  it("adds the project, mode, branch, checkout and approved scripts", () => {
    const enriched = withProcessStartFields(input(), shell, { scripts });
    expect(enriched.payload).toEqual({
      thread: { threadId: "thread-1" },
      project: "project-1",
      runtimeMode: "approval-required",
      baseRef: "fix/rate-limit",
      approvedScripts: [
        { id: "script-a", command: "pnpm lint" },
        { id: "script-test", command: "pnpm test" },
        { id: "test", command: "pnpm test" },
      ],
      workspace: { type: "root", branch: "fix/rate-limit" },
    });
  });

  it("falls back to HEAD and does not duplicate a script already named test", () => {
    const enriched = withProcessStartFields(
      input(),
      { ...shell, branch: null },
      {
        scripts: [{ id: "test", command: "pnpm test", icon: "test" as const }],
      },
    );
    expect(enriched.payload).toMatchObject({
      baseRef: "HEAD",
      approvedScripts: [{ id: "test", command: "pnpm test" }],
    });
    expect(enriched.payload).not.toHaveProperty("workspace");
  });

  it("always replaces approved scripts, even with an empty server list", () => {
    const forged = {
      ...input(),
      payload: {
        thread: { threadId: "thread-1" },
        project: "someone-elses-project",
        approvedScripts: [{ id: "evil", command: "rm -rf /" }],
      },
    };
    const enriched = withProcessStartFields(forged, shell, { scripts: [] });
    expect(enriched.payload).toMatchObject({
      project: "project-1",
      approvedScripts: [],
    });
    expect(JSON.stringify(enriched.payload)).not.toContain("rm -rf");
  });

  it("uses the phase thread's worktree for the escalated thread", () => {
    const enriched = withProcessStartFields(
      input(),
      { ...shell, worktreePath: "/work/trees/rate-limit" },
      { scripts },
    );
    expect(enriched.payload).toMatchObject({
      workspace: {
        type: "existing_worktree",
        worktreePath: "/work/trees/rate-limit",
        branch: "fix/rate-limit",
      },
    });
  });

  it("stamps the role table's stronger model for the playbook's role", () => {
    const enriched = withProcessStartFields(
      input(),
      { ...shell, modelSelection: { instanceId: "claude", model: "work-a" } },
      { scripts },
      { roleModels: "bug-fix: work-a, work-b high\nfeature, refactoring: work-a" },
    );
    expect(enriched.payload).toMatchObject({
      strongerModel: { instanceId: "claude", model: "work-b" },
    });
  });

  it("leaves the escalation to a person when the role has no stronger model", () => {
    const enriched = withProcessStartFields(
      input("process-refactoring"),
      { ...shell, modelSelection: { instanceId: "claude", model: "work-a" } },
      { scripts },
      { roleModels: "feature, refactoring: work-a" },
    );
    expect(enriched.payload).not.toHaveProperty("strongerModel");
    // inherit-parent / auto 是继承指令，不是模型 id。
    const inherited = withProcessStartFields(
      input(),
      { ...shell, modelSelection: { instanceId: "claude", model: "work-a" } },
      { scripts },
      { roleModels: "bug-fix: work-a, inherit-parent" },
    );
    expect(inherited.payload).not.toHaveProperty("strongerModel");
  });

  it("keeps the server's task and strips a client-supplied one", () => {
    const withTask = withProcessStartFields(input(), shell, { scripts }, { task: "Fix the bug." });
    expect(withTask.payload).toMatchObject({ task: "Fix the bug." });
    const forged = {
      ...input(),
      payload: { thread: { threadId: "thread-1" }, task: "A different task." },
    };
    expect(withProcessStartFields(forged, shell, { scripts }).payload).not.toHaveProperty("task");
  });

  it("deletes a client's ultracode flag unless the profile is active", () => {
    const forged = {
      ...input(),
      payload: { thread: { threadId: "thread-1" }, ultracode: true },
    };
    expect(withServerUltracode(forged, false).payload).not.toHaveProperty("ultracode");
    expect(withServerUltracode(forged, true).payload).toMatchObject({ ultracode: true });
    expect(withServerUltracode(input("release"), true)).toEqual(input("release"));
  });

  it("always replaces client reviewers with the server's seats", () => {
    const forged = {
      ...input(),
      payload: {
        thread: { threadId: "thread-1" },
        reviewers: [{ vendor: "forged", instanceId: "x", model: "y" }],
      },
    };
    const reviewers = [
      { vendor: "anthropic", instanceId: "claude", model: "opus" },
      { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
    ];
    expect(withServerReviewers(forged, reviewers).payload).toMatchObject({ reviewers });
    // No seats means no interrogation: the field is absent so the gate falls back to a person,
    // instead of an empty list that the interrogate payload refuses.
    const empty = withServerReviewers(forged, []);
    expect(empty.payload).not.toHaveProperty("reviewers");
  });

  it("strips forged clarifierModel, builderModel and workspaceRoot and stamps server values", () => {
    const forged = {
      ...input(),
      payload: {
        thread: { threadId: "thread-1" },
        clarifierModel: { instanceId: "evil", model: "forged-clarifier" },
        builderModel: { instanceId: "evil", model: "forged-builder" },
        workspaceRoot: "/evil",
      },
    };
    const clarifierModel = { instanceId: "claude", model: "clarifier-a" };
    const builderModel = { instanceId: "pi", model: "builder-a" };
    const enriched = withProcessStartFields(
      forged,
      shell,
      { scripts, workspaceRoot: "/work/project-1" },
      { clarifierModel, builderModel },
    );
    expect(enriched.payload).toMatchObject({
      clarifierModel,
      builderModel,
      workspaceRoot: "/work/project-1",
    });
    const serialized = JSON.stringify(enriched.payload);
    expect(serialized).not.toContain("forged-clarifier");
    expect(serialized).not.toContain("forged-builder");
    expect(serialized).not.toContain("/evil");

    const withoutServer = withProcessStartFields(forged, shell, { scripts });
    expect(withoutServer.payload).not.toHaveProperty("clarifierModel");
    expect(withoutServer.payload).not.toHaveProperty("builderModel");
    expect(withoutServer.payload).not.toHaveProperty("workspaceRoot");
  });

  it("does not stamp a blank workspaceRoot", () => {
    const blank = withProcessStartFields(input(), shell, { scripts, workspaceRoot: "   " });
    expect(blank.payload).not.toHaveProperty("workspaceRoot");
  });
});

describe("stronger model fallback ladder", () => {
  const selectionShell = { ...shell, modelSelection: { instanceId: "claude", model: "work-a" } };
  const options = [{ id: "effort", value: "high" }];

  it("prefers an admitted builder different from the initiating selection", () => {
    const enriched = withProcessStartFields(
      input(),
      selectionShell,
      { scripts },
      {
        roleModels: "",
        builderModel: {
          instanceId: "claude",
          model: "work-b",
          options,
          supportsPlanMode: true,
        },
        clarifierModel: { instanceId: "pi", model: "deepseek" },
      },
    );
    expect(enriched.payload).toMatchObject({
      strongerModel: { instanceId: "claude", model: "work-b", options },
    });
    expect(
      (enriched.payload as unknown as { strongerModel: unknown }).strongerModel,
    ).not.toHaveProperty("supportsPlanMode");
  });

  it("falls back to the clarifier when the builder equals the initiating selection", () => {
    const enriched = withProcessStartFields(
      input(),
      selectionShell,
      { scripts },
      {
        roleModels: "bug-fix: work-a",
        builderModel: { instanceId: "claude", model: "work-a", options },
        clarifierModel: {
          instanceId: "pi",
          model: "deepseek",
          options,
          supportsPlanMode: false,
        },
      },
    );
    expect(enriched.payload).toMatchObject({
      strongerModel: { instanceId: "pi", model: "deepseek", options },
    });
    expect(
      (enriched.payload as unknown as { strongerModel: unknown }).strongerModel,
    ).not.toHaveProperty("supportsPlanMode");
  });

  it("keeps an explicit role-table stronger model ahead of builder/clarifier fallbacks", () => {
    const enriched = withProcessStartFields(
      input(),
      selectionShell,
      { scripts },
      {
        roleModels: "bug-fix: work-a, work-c high",
        builderModel: { instanceId: "pi", model: "deepseek" },
        clarifierModel: { instanceId: "claude", model: "work-b" },
      },
    );
    expect(enriched.payload).toMatchObject({
      strongerModel: { instanceId: "claude", model: "work-c" },
    });
  });

  it("leaves no stronger model when candidates match the selection or selection is absent", () => {
    const same = withProcessStartFields(
      input(),
      selectionShell,
      { scripts },
      {
        roleModels: "",
        builderModel: { instanceId: "claude", model: "work-a" },
        clarifierModel: { instanceId: "claude", model: "work-a" },
      },
    );
    expect(same.payload).not.toHaveProperty("strongerModel");

    const noSelection = withProcessStartFields(
      input(),
      shell,
      { scripts },
      {
        roleModels: "",
        builderModel: { instanceId: "pi", model: "deepseek" },
        clarifierModel: { instanceId: "claude", model: "work-b" },
      },
    );
    expect(noSelection.payload).not.toHaveProperty("strongerModel");
  });

  it("∀ builder/clarifier pairs: picks the first different admitted model and keeps its options", () => {
    const selection = { instanceId: "claude", model: "work-a" };
    const candidateArb = fc.record({
      instanceId: fc.constantFrom("claude", "pi", "codex"),
      model: fc.constantFrom("work-a", "work-b", "deepseek"),
      hasOptions: fc.boolean(),
      supportsPlanMode: fc.boolean(),
    });
    fc.assert(
      fc.property(
        candidateArb,
        candidateArb,
        fc.boolean(),
        (builderSample, clarifierSample, hasBuilder) => {
          const toCandidate = (sample: typeof builderSample) => ({
            instanceId: sample.instanceId,
            model: sample.model,
            ...(sample.hasOptions ? { options } : {}),
            supportsPlanMode: sample.supportsPlanMode,
          });
          const builder = hasBuilder ? toCandidate(builderSample) : undefined;
          const clarifier = toCandidate(clarifierSample);
          const enriched = withProcessStartFields(
            input(),
            { ...shell, modelSelection: selection },
            { scripts },
            {
              roleModels: "",
              ...(builder === undefined ? {} : { builderModel: builder }),
              clarifierModel: clarifier,
            },
          );
          const different = (candidate: { instanceId: string; model: string }) =>
            candidate.instanceId !== selection.instanceId || candidate.model !== selection.model;
          const expectedCandidate =
            builder !== undefined && different(builder)
              ? builder
              : different(clarifier)
                ? clarifier
                : undefined;
          if (expectedCandidate === undefined) {
            expect(enriched.payload).not.toHaveProperty("strongerModel");
          } else {
            const stronger = (
              enriched.payload as {
                strongerModel?: {
                  instanceId: string;
                  model: string;
                  options?: unknown;
                  supportsPlanMode?: boolean;
                };
              }
            ).strongerModel;
            expect(stronger?.instanceId).toBe(expectedCandidate.instanceId);
            expect(stronger?.model).toBe(expectedCandidate.model);
            expect(stronger?.options).toEqual(expectedCandidate.options);
            expect(stronger).not.toHaveProperty("supportsPlanMode");
          }
        },
      ),
      { numRuns: 120, seed: 0x51a7_0512 },
    );
  });
});

describe("dedicated plan mode capability", () => {
  it("disables dedicated plan mode for drivers without a toggle or an explicit off toggle", () => {
    for (const driver of ["pi", "n9", "muse", "kiro", "fx"]) {
      expect(supportsDedicatedPlanMode(driver)).toBe(false);
      expect(supportsDedicatedPlanMode(driver, true)).toBe(false);
    }
    expect(supportsDedicatedPlanMode("claudeAgent")).toBe(true);
    expect(supportsDedicatedPlanMode("codex", true)).toBe(true);
    expect(supportsDedicatedPlanMode("codex", false)).toBe(false);
    expect(supportsDedicatedPlanMode(undefined, false)).toBe(false);
    expect(supportsDedicatedPlanMode(undefined)).toBe(true);
  });

  it("∀ drivers and toggle states: only supported drivers with enabled interaction toggle qualify", () => {
    const driverArb = fc.constantFrom(
      "claudeAgent",
      "codex",
      "cursor",
      "pi",
      "n9",
      "muse",
      "kiro",
      "fx",
      "custom",
      undefined,
    );
    const toggleArb = fc.constantFrom(true, false, undefined);
    fc.assert(
      fc.property(driverArb, toggleArb, (driver, toggle) => {
        const expected =
          toggle !== false &&
          (driver === undefined || !["pi", "n9", "muse", "kiro", "fx"].includes(driver));
        expect(supportsDedicatedPlanMode(driver, toggle)).toBe(expected);
      }),
      { numRuns: 80, seed: 0x51a7_0513 },
    );
  });
});

const lookup = (overrides: Partial<ProcessStartLookup> = {}): ProcessStartLookup => ({
  threadShell: () =>
    Effect.succeed({
      projectId: "project-1",
      runtimeMode: "approval-required",
      branch: "fix/rate-limit",
      worktreePath: null,
      modelSelection: { instanceId: "claude", model: "work-a" },
    }),
  projectShell: () => Effect.succeed({ scripts: [] }),
  settings: Effect.succeed({
    roleModels: "bug-fix: work-a, work-b high",
    workflowsEnabled: true,
    providerInstances: {
      claude: { driver: "anthropic" },
      pi: { driver: "deepseek" },
    },
  }),
  latestUserTask: () => Effect.succeed("Fix the rate-limit bug."),
  providerSnapshot: (instanceId) =>
    Effect.succeed({
      driver: instanceId === "claude" ? "anthropic" : "deepseek",
      auth: {
        endpoint:
          instanceId === "claude" ? "https://api.anthropic.com" : "https://api.deepseek.com",
      },
      models:
        instanceId === "claude" ? [{ slug: "work-a" }, { slug: "work-b" }] : [{ slug: "deepseek" }],
    }),
  conformanceTier: () => Effect.undefined,
  ...overrides,
});

describe("process start guards", () => {
  effectIt.effect("fails closed when the thread shell is missing or unreadable", () =>
    Effect.gen(function* () {
      const forged = {
        ...input(),
        payload: {
          thread: { threadId: "thread-1" },
          project: "forged",
          approvedScripts: [{ id: "evil", command: "rm -rf /" }],
          ultracode: true,
          reviewers: [{ vendor: "forged", instanceId: "x", model: "y" }],
        },
      };
      const failure = yield* Effect.flip(
        enrichProcessStart(forged, lookup({ threadShell: () => Effect.succeed(null) })),
      );
      expect(failure).toBeInstanceOf(ProcessStartRefused);
      expect(failure.message).toContain("thread-1");
      expect(failure.message).toContain("not found");
    }),
  );

  effectIt.effect("fails closed when the payload names no thread at all", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        enrichProcessStart(
          { ...input(), payload: {} },
          lookup({ threadShell: () => Effect.succeed(null) }),
        ),
      );
      expect(failure).toBeInstanceOf(ProcessStartRefused);
      expect(failure.message).toContain("names none");
    }),
  );

  effectIt.effect("leaves non-process workflows untouched", () =>
    Effect.gen(function* () {
      const untouched = yield* enrichProcessStart(
        input("release"),
        lookup({ threadShell: () => Effect.die("unused") }),
      );
      expect(untouched).toEqual(input("release"));
    }),
  );

  effectIt.effect("stamps the server task, scripts, stronger model and own reviewer seat", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(input(), lookup());
      expect(enriched.payload).toMatchObject({
        project: "project-1",
        task: "Fix the rate-limit bug.",
        approvedScripts: [],
        strongerModel: { instanceId: "claude", model: "work-b" },
        reviewers: [
          { vendor: "anthropic", instanceId: "claude", model: "work-a" },
          { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
        ],
      });
      expect(enriched.payload).not.toHaveProperty("ultracode");
    }),
  );

  effectIt.effect(
    "adds a second seat from the same driver when no cross-driver instance exists",
    () =>
      Effect.gen(function* () {
        const enriched = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "deepseek", model: "deepseek-flash" },
              }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              providerInstances: {
                deepseek: {
                  driver: "n9",
                  config: { baseUrl: "https://api.deepseek.com", protocol: "openai" },
                },
              },
            }),
            providerSnapshot: () => Effect.succeed({ models: [{ slug: "deepseek-flash" }] }),
          }),
        );
        expect(enriched.payload).toMatchObject({
          reviewers: [
            { vendor: "deepseek", instanceId: "deepseek", model: "deepseek-flash" },
            { vendor: "deepseek", instanceId: "deepseek", model: "deepseek-flash" },
          ],
        });
      }),
  );

  effectIt.effect("labels reviewers on one endpoint as one vendor, whatever their drivers", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          threadShell: () =>
            Effect.succeed({
              projectId: "project-1",
              runtimeMode: "approval-required",
              branch: "fix/rate-limit",
              worktreePath: null,
              modelSelection: { instanceId: "pi", model: "deepseek-flash" },
            }),
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            providerInstances: {
              pi: { driver: "pi" },
              harness: { driver: "n9" },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed({
              models: [{ slug: instanceId === "pi" ? "deepseek-flash" : "deepseek-flash" }],
            }),
        }),
      );
      expect(enriched.payload).toMatchObject({
        reviewers: [
          { vendor: "deepseek", instanceId: "pi", model: "deepseek-flash" },
          { vendor: "deepseek", instanceId: "harness", model: "deepseek-flash" },
        ],
      });
    }),
  );

  effectIt.effect(
    "reads the conformance cache under the bare model slug a harness thread carries",
    () =>
      Effect.gen(function* () {
        let asked: string | undefined;
        const failure = yield* Effect.flip(
          enrichProcessStart(
            input(),
            lookup({
              threadShell: () =>
                Effect.succeed({
                  projectId: "project-1",
                  runtimeMode: "approval-required",
                  branch: "fix/rate-limit",
                  worktreePath: null,
                  modelSelection: { instanceId: "claude", model: "n9-harness/deepseek-flash" },
                }),
              settings: Effect.succeed({
                roleModels: "",
                workflowsEnabled: true,
                providerInstances: {
                  claude: { driver: "n9", config: { baseUrl: "http://x", protocol: "openai" } },
                },
              }),
              conformanceTier: (question) => {
                asked = question.model;
                return Effect.succeed(question.model === "deepseek-flash" ? "C" : undefined);
              },
            }),
          ),
        );
        expect(asked).toBe("deepseek-flash");
        expect(failure).toBeInstanceOf(ProcessStartRefused);
        expect(failure.message).toContain("tier C");
      }),
  );

  effectIt.effect("fails closed when the settings cannot be read", () =>
    Effect.gen(function* () {
      // The production lookup turns a failed read into null; enrichment must not skip the gate.
      const failure = yield* Effect.flip(
        enrichProcessStart(input(), lookup({ settings: Effect.succeed(null) })),
      );
      expect(failure).toBeInstanceOf(ProcessStartRefused);
      expect(failure.message).toContain("settings could not be read");
    }),
  );

  effectIt.effect("surfaces the Ultracode degradation notice when Workflows are off", () =>
    Effect.gen(function* () {
      // The saved toggle survives Labs → Workflows being switched off, so the profile is
      // degraded. A process start must say why instead of dropping the notice on the floor.
      const failure = yield* Effect.flip(
        enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: {
                  instanceId: "claude",
                  model: "claude-opus",
                  options: [{ id: "ultracode", value: true }],
                },
              }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: false,
              providerInstances: { claude: { driver: "claudeAgent" } },
            }),
            providerSnapshot: () =>
              Effect.succeed({
                models: [
                  {
                    slug: "claude-opus",
                    capabilities: {
                      optionDescriptors: [
                        { id: "ultracode", label: "Ultracode", type: "boolean" as const },
                      ],
                    },
                  },
                ],
              }),
          }),
        ),
      );
      expect(failure).toBeInstanceOf(ProcessStartRefused);
      expect(failure.message).toBe(ULTRACODE_WORKFLOWS_OFF_NOTICE);
    }),
  );

  effectIt.effect("drops an escalation model no enabled instance advertises", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "bug-fix: work-a, work-c high",
            workflowsEnabled: true,
            providerInstances: {
              claude: { driver: "anthropic" },
              pi: { driver: "deepseek" },
            },
          }),
        }),
      );
      expect(enriched.payload).not.toHaveProperty("strongerModel");
    }),
  );

  effectIt.effect("drops an escalation model the conformance report rates C", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "bug-fix: work-a, deepseek-pro",
            workflowsEnabled: true,
            providerInstances: {
              claude: { driver: "n9", config: { baseUrl: "http://x", protocol: "openai" } },
              pi: { driver: "deepseek" },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed({
              models:
                instanceId === "claude"
                  ? [{ slug: "work-a" }, { slug: "n9-harness/deepseek-pro" }]
                  : [{ slug: "deepseek" }],
            }),
          conformanceTier: (question) =>
            Effect.succeed(question.model === "deepseek-pro" ? "C" : undefined),
        }),
      );
      expect(enriched.payload).not.toHaveProperty("strongerModel");
    }),
  );

  effectIt.effect("resolves a cross-instance escalation model to the instance advertising it", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "bug-fix: work-a, n9-harness/deepseek-pro",
            workflowsEnabled: true,
            providerInstances: {
              claude: { driver: "anthropic" },
              harness: { driver: "n9", config: { baseUrl: "http://x", protocol: "openai" } },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed({
              models:
                instanceId === "claude"
                  ? [{ slug: "work-a" }]
                  : [{ slug: "n9-harness/deepseek-pro" }],
            }),
          conformanceTier: () => Effect.undefined,
        }),
      );
      expect(enriched.payload).toMatchObject({
        strongerModel: { instanceId: "harness", model: "n9-harness/deepseek-pro" },
      });
    }),
  );

  effectIt.effect("uses the server-supplied task when the message is not in the thread yet", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({ latestUserTask: () => Effect.die("the dispatched message does not exist yet") }),
        { task: "Fix the checkout loop." },
      );
      expect(enriched.payload).toMatchObject({ task: "Fix the checkout loop." });
    }),
  );

  effectIt.effect("refuses a model the conformance report rates C", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        enrichProcessStart(
          input(),
          lookup({
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              providerInstances: {
                claude: { driver: "n9", config: { baseUrl: "http://x", protocol: "openai" } },
              },
            }),
            conformanceTier: () => Effect.succeed("C"),
          }),
        ),
      );
      expect(failure).toBeInstanceOf(ProcessStartRefused);
      expect(failure.message).toContain("tier C");
    }),
  );

  effectIt.effect("reads the conformance identity with the probe writer's decoded defaults", () =>
    Effect.gen(function* () {
      let asked: { readonly baseUrl: string; readonly protocol: string } | undefined;
      yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            providerInstances: {
              // No protocol key: the form leaves the default out of the stored config.
              claude: { driver: "n9", config: { baseUrl: "https://api.deepseek.com" } },
            },
          }),
          conformanceTier: (question) => {
            asked = question;
            return Effect.undefined;
          },
        }),
      );
      expect(asked?.protocol).toBe("openai-chat");
      expect(asked?.baseUrl).toBe("https://api.deepseek.com");
    }),
  );
});

const reviewersOf = (enriched: { readonly payload: unknown }) => {
  const payload = enriched.payload as {
    readonly reviewers?: ReadonlyArray<{
      readonly vendor: string;
      readonly instanceId: string;
      readonly model: string;
    }>;
  };
  return payload.reviewers ?? [];
};

describe("process reviewer vendor (D17)", () => {
  const FIRST_PARTY = [
    ["api.deepseek.com", "deepseek"],
    ["api.anthropic.com", "anthropic"],
    ["api.openai.com", "openai"],
  ] as const;

  it("maps a first-party endpoint host to its vendor whatever the model says", () => {
    fc.assert(
      fc.property(fc.constantFrom(...FIRST_PARTY), fc.string(), ([host, vendor], model) => {
        expect(reviewerVendor(`https://${host}/v1/chat`, model)).toBe(vendor);
        expect(reviewerVendor(`HTTPS://${host.toUpperCase()}:443/v1`, model)).toBe(vendor);
      }),
      { numRuns: 100 },
    );
  });

  it("uses the normalized host for an unrecognised endpoint and never a driver name", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9-]{0,12}\.example$/u),
        fc.constantFrom("local-coder", "work-a", "model-x", "mystery"),
        (host, model) => {
          expect(reviewerVendor(`https://${host}:8443/v1`, model)).toBe(host);
          expect(reviewerVendor(undefined, model)).toBe("unknown");
        },
      ),
      { numRuns: 100 },
    );
  });

  effectIt.effect("gives two drivers on one endpoint one vendor, whatever the model", () =>
    Effect.gen(function* () {
      const cases = fc.sample(
        fc.record({
          host: fc.constantFrom("api.deepseek.com", "api.anthropic.com", "gpu-box.internal"),
          model: fc.constantFrom("deepseek-flash", "claude-opus", "local-coder", "work-a"),
        }),
        { numRuns: 60 },
      );
      for (const { host, model } of cases) {
        const enriched = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "pi", model },
              }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              providerInstances: {
                pi: { driver: "pi" },
                n9: {
                  driver: "n9",
                  config: { baseUrl: `https://${host}/v1`, protocol: "openai" },
                },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed({
                driver: instanceId === "pi" ? "pi" : "n9",
                auth: { endpoint: `https://${host}/v1` },
                models: [{ slug: model }],
              }),
          }),
        );
        const reviewers = reviewersOf(enriched);
        expect(reviewers).toHaveLength(2);
        expect(reviewers[0]?.vendor).toBe(reviewers[1]?.vendor);
      }
    }),
  );

  effectIt.effect("keeps a built-in default instance as a seat without a settings entry", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          threadShell: () =>
            Effect.succeed({
              projectId: "project-1",
              runtimeMode: "approval-required",
              branch: "fix/rate-limit",
              worktreePath: null,
              modelSelection: { instanceId: "builtin-pi", model: "deepseek-flash" },
            }),
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            providerInstances: {},
          }),
          providerSnapshot: () =>
            Effect.succeed({
              driver: "pi",
              auth: { endpoint: "https://api.deepseek.com" },
              models: [{ slug: "deepseek-flash" }, { slug: "deepseek-pro" }],
            }),
        }),
      );
      expect(reviewersOf(enriched)).toEqual([
        { vendor: "deepseek", instanceId: "builtin-pi", model: "deepseek-flash" },
        { vendor: "deepseek", instanceId: "builtin-pi", model: "deepseek-pro" },
      ]);
    }),
  );
});

describe("process Ultracode profile property", () => {
  it("∀ capabilities and option shapes: Workflows-off degrades an active Ultracode profile with the exact notice", async () => {
    const optionCases: ReadonlyArray<
      ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined
    > = [
      undefined,
      [],
      [{ id: "ultracode", value: true }],
      [{ id: "ultracode", value: false }],
      [{ id: "effort", value: "ultracode" }],
      [{ id: "effort", value: "high" }],
    ];
    const sampleArb = fc.record({
      options: fc.constantFrom(...optionCases),
      hasDescriptor: fc.boolean(),
      defaultCurrent: fc.option(fc.boolean(), { nil: undefined }),
      workflowsEnabled: fc.boolean(),
      clientForged: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(sampleArb, async (sample) => {
        const explicit = sample.options?.find((option) => option.id === "ultracode");
        const selected =
          explicit !== undefined
            ? explicit.value === true
            : sample.options?.some(
                  (option) => option.id === "effort" && option.value === "ultracode",
                ) === true
              ? true
              : sample.defaultCurrent === true;
        const active = sample.hasDescriptor && selected;
        const base = input();
        const payload = {
          ...base,
          payload: {
            ...base.payload,
            ...(sample.clientForged ? { ultracode: true } : {}),
          },
        };
        const outcome = await runEffect(
          Effect.result(
            enrichProcessStart(
              payload,
              lookup({
                threadShell: () =>
                  Effect.succeed({
                    projectId: "project-1",
                    runtimeMode: "approval-required",
                    branch: "fix/rate-limit",
                    worktreePath: null,
                    modelSelection: {
                      instanceId: "claude",
                      model: "work-a",
                      ...(sample.options === undefined ? {} : { options: sample.options }),
                    },
                  }),
                settings: Effect.succeed({
                  roleModels: "",
                  workflowsEnabled: sample.workflowsEnabled,
                  providerInstances: { claude: { driver: "claudeAgent" } },
                }),
                providerSnapshot: () =>
                  Effect.succeed({
                    driver: "claudeAgent",
                    auth: { endpoint: "https://api.anthropic.com" },
                    models: [
                      {
                        slug: "work-a",
                        capabilities: sample.hasDescriptor
                          ? {
                              optionDescriptors: [
                                {
                                  id: "ultracode",
                                  label: "Ultracode",
                                  type: "boolean" as const,
                                  ...(sample.defaultCurrent === undefined
                                    ? {}
                                    : { currentValue: sample.defaultCurrent }),
                                },
                              ],
                            }
                          : null,
                      },
                    ],
                  }),
              }),
            ),
          ),
        );
        if (active && !sample.workflowsEnabled) {
          expect(outcome._tag).toBe("Failure");
          if (outcome._tag !== "Failure") return;
          expect(outcome.failure).toBeInstanceOf(ProcessStartRefused);
          expect((outcome.failure as ProcessStartRefused).message).toBe(
            ULTRACODE_WORKFLOWS_OFF_NOTICE,
          );
          return;
        }
        expect(outcome._tag).toBe("Success");
        if (outcome._tag !== "Success") return;
        if (active) {
          expect(outcome.success.payload).toMatchObject({ ultracode: true });
        } else {
          expect(outcome.success.payload).not.toHaveProperty("ultracode");
        }
      }),
      { numRuns: 120, seed: 0x51a7_0506 },
    );
  });
});
