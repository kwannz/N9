// 职责：守住流程启动的模型准入与查找服务映射：clarifier/builder 模型回退、伪造字段剥离与 workspaceRoot。
// 边界：假查找与服务层测试，不查真实数据库、不启引擎。
// 核心不变量：候选实例缺失/禁用/不可用/C 档时安全回退到线程模型；服务端写入字段永远覆盖客户端值。

import { it as effectIt } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@n9tools/contracts";
import { N9_HARNESS_DRIVER_KIND } from "@n9tools/provider-n9/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  admissionLayer,
  enrichProcessStart,
  lookupFromServices,
  makeProcessStartAdmission,
  ProcessStartAdmission,
  type ProcessStartLookup,
} from "./startGuards.ts";

// oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each admission sample is a pure injected effect.
const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const input = () => ({
  workflow: "process-bug-fix",
  payload: {
    thread: { threadId: "thread-1" },
    clarifierModel: { instanceId: "evil", model: "forged-clarifier" },
    builderModel: { instanceId: "evil", model: "forged-builder" },
    workspaceRoot: "/evil",
  },
  idempotencyKey: "key-1",
});

const shellSelection = { instanceId: "claude", model: "work-a" };

const lookup = (overrides: Partial<ProcessStartLookup> = {}): ProcessStartLookup => ({
  threadShell: () =>
    Effect.succeed({
      projectId: "project-1",
      runtimeMode: "approval-required",
      branch: "fix/rate-limit",
      worktreePath: null,
      modelSelection: shellSelection,
    }),
  projectShell: () => Effect.succeed({ scripts: [], workspaceRoot: "/work/project-1" }),
  settings: Effect.succeed({
    roleModels: "bug-fix: work-a, work-b high",
    workflowsEnabled: true,
    providerInstances: {
      claude: { driver: "anthropic" },
      pi: { driver: "deepseek" },
      disabled: { driver: "anthropic", enabled: false },
      codex: { driver: "codex" },
      harness: {
        driver: N9_HARNESS_DRIVER_KIND,
        config: { baseUrl: "http://x", protocol: "openai" },
      },
    },
  }),
  latestUserTask: () => Effect.succeed("Fix the rate-limit bug."),
  providerSnapshot: (instanceId) =>
    Effect.succeed(
      instanceId === "disabled" || instanceId === "missing"
        ? null
        : {
            driver:
              instanceId === "harness"
                ? N9_HARNESS_DRIVER_KIND
                : instanceId === "claude"
                  ? "anthropic"
                  : instanceId === "pi"
                    ? "deepseek"
                    : "codex",
            auth: {
              endpoint:
                instanceId === "claude" ? "https://api.anthropic.com" : "https://api.deepseek.com",
            },
            models:
              instanceId === "claude"
                ? [{ slug: "work-a" }, { slug: "work-b" }]
                : instanceId === "harness"
                  ? [{ slug: "deepseek-pro" }]
                  : [{ slug: "deepseek" }],
          },
    ),
  conformanceTier: () => Effect.undefined,
  ...overrides,
});

const reviewersOf = (enriched: { readonly payload: unknown }) => {
  const payload = enriched.payload as {
    readonly reviewers?: ReadonlyArray<{
      readonly vendor: string;
      readonly instanceId: string;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    }>;
  };
  return payload.reviewers ?? [];
};

describe("process start model admission", () => {
  effectIt.effect("stamps configured admitted clarifier/builder models and workspaceRoot", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "bug-fix: work-a, work-b high",
            workflowsEnabled: true,
            requirementsModelSelection: { instanceId: "pi", model: "deepseek" },
            builderModelSelection: { instanceId: "claude", model: "work-b" },
            providerInstances: {
              claude: { driver: "anthropic" },
              pi: { driver: "deepseek" },
            },
          }),
        }),
      );
      expect(enriched.payload).toMatchObject({
        clarifierModel: { instanceId: "pi", model: "deepseek" },
        builderModel: { instanceId: "claude", model: "work-b" },
        workspaceRoot: "/work/project-1",
      });
      const serialized = JSON.stringify(enriched.payload);
      expect(serialized).not.toContain("forged-clarifier");
      expect(serialized).not.toContain("forged-builder");
      expect(serialized).not.toContain("/evil");
    }),
  );

  effectIt.effect("falls back to the shell model when selections are null or undefined", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            requirementsModelSelection: null,
            builderModelSelection: null,
            providerInstances: { claude: { driver: "anthropic" } },
          }),
        }),
      );
      expect(enriched.payload).toMatchObject({
        clarifierModel: shellSelection,
        builderModel: shellSelection,
      });
    }),
  );

  effectIt.effect("falls back to the shell model when an instance is disabled or missing", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            requirementsModelSelection: { instanceId: "disabled", model: "blocked" },
            builderModelSelection: { instanceId: "missing", model: "absent" },
            providerInstances: {
              claude: { driver: "anthropic" },
              disabled: { driver: "anthropic", enabled: false },
            },
          }),
        }),
      );
      expect(enriched.payload).toMatchObject({
        clarifierModel: shellSelection,
        builderModel: shellSelection,
      });
    }),
  );

  effectIt.effect("falls back to the shell model when the provider snapshot is unavailable", () =>
    Effect.gen(function* () {
      const base = lookup();
      const enriched = yield* enrichProcessStart(input(), {
        ...base,
        settings: Effect.succeed({
          roleModels: "",
          workflowsEnabled: true,
          requirementsModelSelection: { instanceId: "codex", model: "gpt-x" },
          builderModelSelection: { instanceId: "codex", model: "gpt-x" },
          providerInstances: {
            claude: { driver: "anthropic" },
            codex: { driver: "codex" },
          },
        }),
        providerSnapshot: (instanceId) =>
          instanceId === "codex"
            ? Effect.succeed(null)
            : Effect.succeed({
                driver: "anthropic",
                auth: { endpoint: "https://api.anthropic.com" },
                models: [{ slug: "work-a" }],
              }),
      });
      expect(enriched.payload).toMatchObject({
        clarifierModel: shellSelection,
        builderModel: shellSelection,
      });
    }),
  );

  effectIt.effect("stamps unconfigured default codex and claudeAgent instances", () =>
    Effect.gen(function* () {
      const snapshotFor = (instanceId: string) =>
        Effect.succeed({
          driver:
            instanceId === "claudeAgent"
              ? "claudeAgent"
              : instanceId === "claude"
                ? "anthropic"
                : "codex",
          auth: { endpoint: "https://api.example.com" },
          models: [{ slug: instanceId === "claudeAgent" ? "claude-opus" : "gpt-5" }],
        });
      const cases = [
        {
          clarifierModel: { instanceId: "codex", model: "gpt-5" },
          builderModel: { instanceId: "claudeAgent", model: "claude-opus" },
        },
        {
          clarifierModel: { instanceId: "claudeAgent", model: "claude-opus" },
          builderModel: { instanceId: "codex", model: "gpt-5" },
        },
      ];
      for (const selected of cases) {
        const enriched = yield* enrichProcessStart(
          input(),
          lookup({
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              requirementsModelSelection: selected.clarifierModel,
              builderModelSelection: selected.builderModel,
              providerInstances: {},
            }),
            providerSnapshot: snapshotFor,
          }),
        );
        expect(enriched.payload).toMatchObject({
          clarifierModel: selected.clarifierModel,
          builderModel: selected.builderModel,
        });
      }
    }),
  );

  effectIt.effect("falls back when default instances are disabled in config or missing", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            requirementsModelSelection: { instanceId: "codex", model: "gpt-5" },
            builderModelSelection: { instanceId: "missing", model: "none" },
            providerInstances: {
              codex: { driver: "codex", enabled: true, config: { enabled: false } },
              claudeAgent: {
                driver: "claudeAgent",
                enabled: true,
                config: { enabled: false },
              },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed({
              driver: instanceId === "claude" ? "anthropic" : "codex",
              auth: { endpoint: "https://api.example.com" },
              models: [{ slug: "work-a" }],
            }),
        }),
      );
      expect(enriched.payload).toMatchObject({
        clarifierModel: shellSelection,
        builderModel: shellSelection,
      });
    }),
  );

  effectIt.effect("falls back to the shell model when the candidate is conformance tier C", () =>
    Effect.gen(function* () {
      let asked = 0;
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "",
            workflowsEnabled: true,
            requirementsModelSelection: { instanceId: "harness", model: "deepseek-pro" },
            builderModelSelection: { instanceId: "harness", model: "deepseek-pro" },
            providerInstances: {
              claude: { driver: "anthropic" },
              harness: {
                driver: N9_HARNESS_DRIVER_KIND,
                config: { baseUrl: "http://x", protocol: "openai" },
              },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed({
              driver: instanceId === "harness" ? N9_HARNESS_DRIVER_KIND : "anthropic",
              models: instanceId === "harness" ? [{ slug: "deepseek-pro" }] : [{ slug: "work-a" }],
            }),
          conformanceTier: (question) => {
            asked += 1;
            return Effect.succeed(question.model === "deepseek-pro" ? "C" : undefined);
          },
        }),
      );
      expect(asked).toBe(2);
      expect(enriched.payload).toMatchObject({
        clarifierModel: shellSelection,
        builderModel: shellSelection,
      });
    }),
  );

  it("∀ clarifier selections: absent default instances are admitted and disabled/missing configs fall back", async () => {
    const sampleArb = fc.record({
      instanceId: fc.constantFrom("codex", "claudeAgent", "missing", "claude"),
      model: fc.constantFrom("work-a", "gpt-5", ""),
      present: fc.boolean(),
      topEnabled: fc.option(fc.boolean(), { nil: undefined }),
      nestedEnabled: fc.option(fc.boolean(), { nil: undefined }),
    });
    await fc.assert(
      fc.asyncProperty(sampleArb, async (sample) => {
        const selection = { instanceId: sample.instanceId, model: sample.model };
        const providerInstances = sample.present
          ? {
              [sample.instanceId]: {
                driver: sample.instanceId === "claude" ? "anthropic" : sample.instanceId,
                ...(sample.topEnabled === undefined ? {} : { enabled: sample.topEnabled }),
                ...(sample.nestedEnabled === undefined
                  ? {}
                  : { config: { enabled: sample.nestedEnabled } }),
              },
            }
          : {};
        const admitted =
          sample.model.trim() !== "" &&
          (sample.present
            ? sample.topEnabled !== false && sample.nestedEnabled !== false
            : sample.instanceId === "codex" || sample.instanceId === "claudeAgent");
        const outcome = await runEffect(
          Effect.result(
            enrichProcessStart(
              input(),
              lookup({
                settings: Effect.succeed({
                  roleModels: "",
                  workflowsEnabled: true,
                  requirementsModelSelection: selection,
                  providerInstances,
                }),
                providerSnapshot: (instanceId) =>
                  Effect.succeed({
                    driver: instanceId === "claude" ? "anthropic" : instanceId,
                    auth: { endpoint: "https://api.example.com" },
                    models: [{ slug: sample.model === "" ? "fallback" : sample.model }],
                  }),
              }),
            ),
          ),
        );
        expect(outcome._tag).toBe("Success");
        if (outcome._tag !== "Success") return;
        expect(outcome.success.payload).toMatchObject({
          clarifierModel: admitted ? selection : shellSelection,
          builderModel: shellSelection,
        });
      }),
      { numRuns: 80, seed: 0x51a7_0505 },
    );
  });
});

describe("lookupFromServices", () => {
  effectIt.effect("reads new model selections and project workspaceRoot from services", () =>
    Effect.gen(function* () {
      const requirementsModelSelection = { instanceId: "claude", model: "req-model" };
      const builderModelSelection = { instanceId: "pi", model: "build-model" };
      const layer = Layer.mergeAll(
        Layer.succeed(
          ThreadManagement.ThreadManagementService,
          ThreadManagement.ThreadManagementService.of({
            getThreadShell: () =>
              Effect.succeed({
                projectId: ProjectId.make("project-1"),
                runtimeMode: "approval-required",
                branch: "main",
                worktreePath: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claude"),
                  model: "work-a",
                },
              }),
            getProjectThreadRecords: () => Effect.die("unused in this test"),
          } as never),
        ),
        Layer.succeed(
          ProjectService.ProjectService,
          ProjectService.ProjectService.of({
            getShell: () =>
              Effect.succeedSome({
                workspaceRoot: "/work/project-1",
                scripts: [
                  {
                    id: "test",
                    name: "Test",
                    command: "pnpm test",
                    icon: "test",
                    runOnWorktreeCreate: false,
                  },
                ],
              }),
          } as never),
        ),
        Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          ProviderInstanceRegistry.ProviderInstanceRegistry.of({} as never),
        ),
        Layer.succeed(
          ServerSettings.ServerSettingsService,
          ServerSettings.ServerSettingsService.of({
            getSettings: Effect.succeed({
              roleModels: "judgment and prose: judge-a",
              workflowsEnabled: true,
              providerInstances: {},
              requirementsModelSelection,
              builderModelSelection,
            }),
          } as never),
        ),
        Layer.succeed(
          ServerConfig.ServerConfig,
          ServerConfig.ServerConfig.of({ providerStatusCacheDir: "/tmp/n9-cache" } as never),
        ),
      );
      const resolved = yield* lookupFromServices().pipe(Effect.provide(layer));
      const settings = yield* resolved.settings;
      expect(settings).toMatchObject({
        roleModels: "judgment and prose: judge-a",
        workflowsEnabled: true,
        requirementsModelSelection,
        builderModelSelection,
      });
      const project = yield* resolved.projectShell("project-1");
      expect(project).toMatchObject({
        workspaceRoot: "/work/project-1",
        scripts: [{ id: "test", command: "pnpm test", icon: "test" }],
      });
      const thread = yield* resolved.threadShell("thread-1");
      expect(thread).toMatchObject({
        projectId: "project-1",
        modelSelection: { instanceId: "claude", model: "work-a" },
      });
    }),
  );
});

describe("clarifier plan mode capability", () => {
  effectIt.effect(
    "stamps supportsPlanMode from driver and interaction toggle while preserving options",
    () =>
      Effect.gen(function* () {
        const scenarios: ReadonlyArray<{
          readonly driver: string;
          readonly expected: boolean;
          readonly show?: boolean;
          readonly presentation?: { readonly showInteractionModeToggle: boolean };
        }> = [
          { driver: "claudeAgent", expected: true, show: true },
          { driver: "codex", expected: true },
          { driver: "pi", expected: false, show: true },
          { driver: "n9", expected: false, show: true },
          { driver: "muse", expected: false, show: true },
          { driver: "kiro", expected: false, show: true },
          { driver: "fx", expected: false, show: true },
          { driver: "claudeAgent", expected: false, show: false },
          {
            driver: "claudeAgent",
            expected: false,
            show: true,
            presentation: { showInteractionModeToggle: false },
          },
        ];
        for (const scenario of scenarios) {
          const options = [{ id: "effort", value: "high" }];
          const enriched = yield* enrichProcessStart(
            input(),
            lookup({
              threadShell: () =>
                Effect.succeed({
                  projectId: "project-1",
                  runtimeMode: "approval-required",
                  branch: "fix/rate-limit",
                  worktreePath: null,
                  modelSelection: { instanceId: "target", model: "work-a" },
                }),
              settings: Effect.succeed({
                roleModels: "",
                workflowsEnabled: true,
                requirementsModelSelection: {
                  instanceId: "target",
                  model: "work-b",
                  options,
                },
                providerInstances: { target: { driver: scenario.driver, enabled: true } },
              }),
              providerSnapshot: () =>
                Effect.succeed({
                  driver: scenario.driver,
                  ...(scenario.show === undefined
                    ? {}
                    : { showInteractionModeToggle: scenario.show }),
                  ...("presentation" in scenario ? { presentation: scenario.presentation } : {}),
                  models: [{ slug: "work-a" }, { slug: "work-b" }],
                }),
            }),
          );
          expect(enriched.payload).toMatchObject({
            clarifierModel: {
              instanceId: "target",
              model: "work-b",
              options,
              supportsPlanMode: scenario.expected,
            },
          });
        }
      }),
  );
});

describe("interrogate model selection and reviewer seats", () => {
  effectIt.effect(
    "uses interrogateModelSelection as first reviewer seat with options and a second seat",
    () =>
      Effect.gen(function* () {
        const options = [{ id: "effort", value: "high" }];
        const enriched = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              interrogateModelSelection: {
                instanceId: "pi",
                model: "deepseek-pro",
                options,
              },
              providerInstances: {
                claude: { driver: "claudeAgent" },
                pi: { driver: "pi" },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }],
                    }
                  : instanceId === "pi"
                    ? {
                        driver: "pi",
                        auth: { endpoint: "https://api.deepseek.com" },
                        models: [{ slug: "deepseek-pro" }],
                      }
                    : null,
              ),
          }),
        );
        expect(reviewersOf(enriched)).toEqual([
          {
            vendor: "deepseek",
            instanceId: "pi",
            model: "deepseek-pro",
            options,
          },
          { vendor: "anthropic", instanceId: "claude", model: "work-b" },
        ]);
      }),
  );

  effectIt.effect(
    "never picks the author model as second seat when another instance or sibling has a non-author model",
    () =>
      Effect.gen(function* () {
        const shell = (modelSelection: { readonly instanceId: string; readonly model: string }) =>
          Effect.succeed({
            projectId: "project-1",
            runtimeMode: "approval-required",
            branch: "fix/rate-limit",
            worktreePath: null,
            modelSelection,
          });

        const crossInstance = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () => shell({ instanceId: "claude", model: "work-a" }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              interrogateModelSelection: { instanceId: "pi", model: "deepseek" },
              providerInstances: {
                claude: { driver: "claudeAgent" },
                pi: { driver: "pi" },
                codex: { driver: "codex" },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }],
                    }
                  : instanceId === "pi"
                    ? {
                        driver: "pi",
                        auth: { endpoint: "https://api.deepseek.com" },
                        models: [{ slug: "deepseek" }],
                      }
                    : instanceId === "codex"
                      ? {
                          driver: "codex",
                          auth: { endpoint: "https://api.openai.com" },
                          models: [{ slug: "gpt-5" }],
                        }
                      : null,
              ),
          }),
        );
        expect(reviewersOf(crossInstance)).toEqual([
          { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          { vendor: "openai", instanceId: "codex", model: "gpt-5" },
        ]);

        const authorSibling = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () => shell({ instanceId: "claude", model: "work-a" }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              interrogateModelSelection: { instanceId: "pi", model: "deepseek" },
              providerInstances: {
                claude: { driver: "claudeAgent" },
                pi: { driver: "pi" },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }],
                    }
                  : instanceId === "pi"
                    ? {
                        driver: "pi",
                        auth: { endpoint: "https://api.deepseek.com" },
                        models: [{ slug: "deepseek" }],
                      }
                    : null,
              ),
          }),
        );
        expect(reviewersOf(authorSibling)).toEqual([
          { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          { vendor: "anthropic", instanceId: "claude", model: "work-b" },
        ]);
      }),
  );

  it("∀ enabled model sets: with any non-author/non-first model, the second seat avoids both", async () => {
    const sampleArb = fc.record({
      claudeHasWorkB: fc.boolean(),
      claudeHasWorkC: fc.boolean(),
      piHasLite: fc.boolean(),
      codexEnabled: fc.boolean(),
      codexHasGpt5: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(sampleArb, async (sample) => {
        const claudeModels = [
          "work-a",
          ...(sample.claudeHasWorkB ? ["work-b"] : []),
          ...(sample.claudeHasWorkC ? ["work-c"] : []),
        ];
        const piModels = ["deepseek", ...(sample.piHasLite ? ["deepseek-lite"] : [])];
        const codexModels = sample.codexHasGpt5 ? ["gpt-5"] : [];
        const providerInstances = {
          claude: { driver: "claudeAgent" },
          pi: { driver: "pi" },
          ...(sample.codexEnabled ? { codex: { driver: "codex" } } : {}),
        };
        const alternatives = [
          ...claudeModels.filter((model) => model !== "work-a"),
          ...piModels.filter((model) => model !== "deepseek"),
          ...(sample.codexEnabled ? codexModels : []),
        ];
        const enriched = await runEffect(
          enrichProcessStart(
            input(),
            lookup({
              threadShell: () =>
                Effect.succeed({
                  projectId: "project-1",
                  runtimeMode: "approval-required",
                  branch: "fix/rate-limit",
                  worktreePath: null,
                  modelSelection: { instanceId: "claude", model: "work-a" },
                }),
              settings: Effect.succeed({
                roleModels: "",
                workflowsEnabled: true,
                interrogateModelSelection: { instanceId: "pi", model: "deepseek" },
                providerInstances,
              }),
              providerSnapshot: (instanceId) =>
                Effect.succeed(
                  instanceId === "claude"
                    ? {
                        driver: "claudeAgent",
                        auth: { endpoint: "https://api.anthropic.com" },
                        models: claudeModels.map((slug) => ({ slug })),
                      }
                    : instanceId === "pi"
                      ? {
                          driver: "pi",
                          auth: { endpoint: "https://api.deepseek.com" },
                          models: piModels.map((slug) => ({ slug })),
                        }
                      : instanceId === "codex" && sample.codexEnabled
                        ? {
                            driver: "codex",
                            auth: { endpoint: "https://api.openai.com" },
                            models: codexModels.map((slug) => ({ slug })),
                          }
                        : null,
                ),
            }),
          ),
        );
        const reviewers = reviewersOf(enriched);
        expect(reviewers[0]).toMatchObject({ instanceId: "pi", model: "deepseek" });
        expect(reviewers).toHaveLength(2);
        if (alternatives.length > 0) {
          const second = reviewers[1];
          expect(second).toBeDefined();
          const isAuthor = second?.instanceId === "claude" && second?.model === "work-a";
          const isFirstSeat = second?.instanceId === "pi" && second?.model === "deepseek";
          expect(isAuthor).toBe(false);
          expect(isFirstSeat).toBe(false);
        }
      }),
      { numRuns: 120, seed: 0x51a7_0516 },
    );
  });

  effectIt.effect(
    "returns the original selection first seat when interrogate is unconfigured or rejected",
    () =>
      Effect.gen(function* () {
        const snapshotFor = (instanceId: string) =>
          Effect.succeed(
            instanceId === "claude"
              ? {
                  driver: "claudeAgent",
                  auth: { endpoint: "https://api.anthropic.com" },
                  models: [{ slug: "work-a" }, { slug: "work-b" }],
                }
              : null,
          );
        const scenarios: ReadonlyArray<{
          readonly interrogateModelSelection?: {
            readonly instanceId: string;
            readonly model: string;
          } | null;
          readonly extraInstances?: Readonly<
            Record<string, { readonly driver: string; readonly enabled: boolean }>
          >;
        }> = [
          { interrogateModelSelection: null },
          {},
          {
            interrogateModelSelection: { instanceId: "disabled", model: "blocked" },
            extraInstances: { disabled: { driver: "pi", enabled: false } },
          },
        ];
        for (const scenario of scenarios) {
          const options = [{ id: "effort", value: "high" }];
          const enriched = yield* enrichProcessStart(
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
                    model: "work-a",
                    options,
                  },
                }),
              settings: Effect.succeed({
                roleModels: "",
                workflowsEnabled: true,
                ...(scenario.interrogateModelSelection === undefined
                  ? {}
                  : { interrogateModelSelection: scenario.interrogateModelSelection }),
                providerInstances: {
                  claude: { driver: "claudeAgent" },
                  ...scenario.extraInstances,
                },
              }),
              providerSnapshot: snapshotFor,
            }),
          );
          expect(reviewersOf(enriched)).toEqual([
            {
              vendor: "anthropic",
              instanceId: "claude",
              model: "work-a",
              options,
            },
            { vendor: "anthropic", instanceId: "claude", model: "work-b" },
          ]);
        }

        let tierModel: string | undefined;
        const rejectedByTier = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              interrogateModelSelection: { instanceId: "harness", model: "deepseek-pro" },
              providerInstances: {
                claude: { driver: "claudeAgent" },
                harness: {
                  driver: N9_HARNESS_DRIVER_KIND,
                  config: { baseUrl: "http://x", protocol: "openai" },
                },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }],
                    }
                  : instanceId === "harness"
                    ? {
                        driver: N9_HARNESS_DRIVER_KIND,
                        models: [{ slug: "deepseek-pro" }],
                      }
                    : null,
              ),
            conformanceTier: (question) => {
              tierModel = question.model;
              return Effect.succeed("C");
            },
          }),
        );
        expect(tierModel).toBe("deepseek-pro");
        expect(reviewersOf(rejectedByTier)[0]).toEqual({
          vendor: "anthropic",
          instanceId: "claude",
          model: "work-a",
        });
        expect(reviewersOf(rejectedByTier)).toHaveLength(2);
      }),
  );

  effectIt.effect(
    "picks a distinct same-instance sibling when interrogate shares the author instance",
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
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed({
              roleModels: "",
              workflowsEnabled: true,
              interrogateModelSelection: { instanceId: "claude", model: "work-b" },
              providerInstances: {
                claude: { driver: "claudeAgent" },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }, { slug: "work-c" }],
                    }
                  : null,
              ),
          }),
        );
        expect(reviewersOf(enriched)).toEqual([
          { vendor: "anthropic", instanceId: "claude", model: "work-b" },
          { vendor: "anthropic", instanceId: "claude", model: "work-c" },
        ]);
      }),
  );
});

describe("unconfigured default instance scanning", () => {
  effectIt.effect(
    "resolves stronger models from unconfigured default instances and rejects fake snapshots",
    () =>
      Effect.gen(function* () {
        const baseSettings = {
          roleModels: "bug-fix: work-a, gpt-5 high",
          workflowsEnabled: true,
          providerInstances: { claude: { driver: "claudeAgent" } },
        };
        const snapshotFor = (instanceId: string) =>
          Effect.succeed(
            instanceId === "claude"
              ? {
                  driver: "claudeAgent",
                  auth: { endpoint: "https://api.anthropic.com" },
                  models: [{ slug: "work-a" }],
                }
              : instanceId === "codex"
                ? {
                    driver: "codex",
                    auth: { endpoint: "https://api.openai.com" },
                    models: [{ slug: "gpt-5" }],
                  }
                : null,
          );
        const enriched = yield* enrichProcessStart(
          input(),
          lookup({
            settings: Effect.succeed(baseSettings),
            providerSnapshot: snapshotFor,
          }),
        );
        expect(enriched.payload).toMatchObject({
          strongerModel: { instanceId: "codex", model: "gpt-5" },
        });

        const mismatch = yield* enrichProcessStart(
          input(),
          lookup({
            settings: Effect.succeed(baseSettings),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? { driver: "claudeAgent", models: [{ slug: "work-a" }] }
                  : instanceId === "codex"
                    ? { driver: "pi", models: [{ slug: "gpt-5" }] }
                    : null,
              ),
          }),
        );
        expect(mismatch.payload).not.toHaveProperty("strongerModel");

        const nestedDisabled = yield* enrichProcessStart(
          input(),
          lookup({
            settings: Effect.succeed({
              ...baseSettings,
              providerInstances: {
                claude: { driver: "claudeAgent" },
                codex: { driver: "codex", config: { enabled: false } },
              },
            }),
            providerSnapshot: snapshotFor,
          }),
        );
        expect(nestedDisabled.payload).not.toHaveProperty("strongerModel");
      }),
  );

  effectIt.effect(
    "fills the second reviewer seat from real unconfigured defaults and skips mismatches",
    () =>
      Effect.gen(function* () {
        const baseSettings = {
          roleModels: "",
          workflowsEnabled: true,
          providerInstances: {
            claude: { driver: "claudeAgent" },
            other: { driver: "pi", config: { enabled: false } },
          },
        };
        const withDefault = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed(baseSettings),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }],
                    }
                  : instanceId === "codex"
                    ? {
                        driver: "codex",
                        auth: { endpoint: "https://api.openai.com" },
                        models: [{ slug: "gpt-5" }],
                      }
                    : instanceId === "other"
                      ? {
                          driver: "pi",
                          auth: { endpoint: "https://api.deepseek.com" },
                          models: [{ slug: "deepseek" }],
                        }
                      : null,
              ),
          }),
        );
        expect(reviewersOf(withDefault)).toEqual([
          { vendor: "anthropic", instanceId: "claude", model: "work-a" },
          { vendor: "openai", instanceId: "codex", model: "gpt-5" },
        ]);

        const mismatch = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed(baseSettings),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      auth: { endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }],
                    }
                  : instanceId === "codex"
                    ? {
                        driver: "pi",
                        auth: { endpoint: "https://api.openai.com" },
                        models: [{ slug: "gpt-5" }],
                      }
                    : null,
              ),
          }),
        );
        expect(reviewersOf(mismatch)).toEqual([
          { vendor: "anthropic", instanceId: "claude", model: "work-a" },
          { vendor: "anthropic", instanceId: "claude", model: "work-b" },
        ]);
      }),
  );
});

describe("default stronger model fallback ladder", () => {
  effectIt.effect(
    "falls back to admitted builder or clarifier with options and strips plan capability",
    () =>
      Effect.gen(function* () {
        const snapshotFor = (instanceId: string) =>
          Effect.succeed(
            instanceId === "claude"
              ? {
                  driver: "claudeAgent",
                  auth: { endpoint: "https://api.anthropic.com" },
                  models: [{ slug: "work-a" }, { slug: "work-b" }],
                }
              : instanceId === "pi"
                ? {
                    driver: "pi",
                    auth: { endpoint: "https://api.deepseek.com" },
                    models: [{ slug: "deepseek" }],
                  }
                : null,
          );
        const baseSettings = {
          roleModels: "",
          workflowsEnabled: true,
          providerInstances: {
            claude: { driver: "claudeAgent" },
            pi: { driver: "pi" },
          },
        };
        const options = [{ id: "effort", value: "high" }];
        const builder = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed({
              ...baseSettings,
              builderModelSelection: { instanceId: "pi", model: "deepseek", options },
            }),
            providerSnapshot: snapshotFor,
          }),
        );
        expect(builder.payload).toMatchObject({
          strongerModel: { instanceId: "pi", model: "deepseek", options },
        });
        expect(
          (builder.payload as unknown as { strongerModel: unknown }).strongerModel,
        ).not.toHaveProperty("supportsPlanMode");

        const clarifier = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed({
              ...baseSettings,
              requirementsModelSelection: { instanceId: "pi", model: "deepseek", options },
              builderModelSelection: { instanceId: "claude", model: "work-a" },
            }),
            providerSnapshot: snapshotFor,
          }),
        );
        expect(clarifier.payload).toMatchObject({
          clarifierModel: {
            instanceId: "pi",
            model: "deepseek",
            options,
            supportsPlanMode: false,
          },
          strongerModel: { instanceId: "pi", model: "deepseek", options },
        });
        expect(
          (clarifier.payload as unknown as { strongerModel: unknown }).strongerModel,
        ).not.toHaveProperty("supportsPlanMode");

        const explicitInvalid = yield* enrichProcessStart(
          input(),
          lookup({
            threadShell: () =>
              Effect.succeed({
                projectId: "project-1",
                runtimeMode: "approval-required",
                branch: "fix/rate-limit",
                worktreePath: null,
                modelSelection: { instanceId: "claude", model: "work-a" },
              }),
            settings: Effect.succeed({
              ...baseSettings,
              roleModels: "bug-fix: work-a, missing-model high",
              builderModelSelection: { instanceId: "pi", model: "deepseek", options },
            }),
            providerSnapshot: snapshotFor,
          }),
        );
        expect(explicitInvalid.payload).not.toHaveProperty("strongerModel");
      }),
  );
});

describe("process start admission lock", () => {
  effectIt.effect(
    "serializes same-thread critical sections while different threads stay parallel",
    () =>
      Effect.gen(function* () {
        const admission = yield* makeProcessStartAdmission();
        let active = 0;
        let maxActive = 0;
        const order: Array<string> = [];
        const sameThread = (index: number) =>
          admission.withThreadLock(
            ThreadId.make("thread-1"),
            Effect.gen(function* () {
              active += 1;
              maxActive = Math.max(maxActive, active);
              order.push(`enter-${index}`);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              order.push(`exit-${index}`);
              active -= 1;
            }),
          );
        yield* Effect.all(
          Array.from({ length: 8 }, (_, index) => sameThread(index)),
          { concurrency: "unbounded" },
        );
        expect(maxActive).toBe(1);
        expect(order).toHaveLength(16);

        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* admission
          .withThreadLock(
            ThreadId.make("thread-a"),
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as("a"),
            ),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(entered);
        expect(
          yield* admission.withThreadLock(ThreadId.make("thread-b"), Effect.succeed("b")),
        ).toBe("b");
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(holder)).toBe("a");
      }),
  );

  effectIt.effect("releases the lock after failures and interruption and provides via layer", () =>
    Effect.gen(function* () {
      const admission = yield* makeProcessStartAdmission();
      const failure = yield* Effect.flip(
        admission.withThreadLock(ThreadId.make("thread-fail"), Effect.fail("boom")),
      );
      expect(failure).toBe("boom");
      expect(
        yield* admission.withThreadLock(ThreadId.make("thread-fail"), Effect.succeed(42)),
      ).toBe(42);

      const entered = yield* Deferred.make<void>();
      const holder = yield* admission
        .withThreadLock(
          ThreadId.make("thread-interrupt"),
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);
      const waiter = yield* admission
        .withThreadLock(ThreadId.make("thread-interrupt"), Effect.succeed("next"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(holder);
      expect(yield* Fiber.join(waiter)).toBe("next");

      const viaLayer = yield* Effect.gen(function* () {
        const service = yield* ProcessStartAdmission;
        return yield* service.withThreadLock(ThreadId.make("thread-layer"), Effect.succeed("ok"));
      }).pipe(Effect.provide(admissionLayer));
      expect(viaLayer).toBe("ok");
    }),
  );

  it("∀ concurrent mixed-thread workloads: each thread never overlaps and failures release", async () => {
    const opArb = fc.record({
      thread: fc.constantFrom("a", "b", "c"),
      fail: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 24 }), async (ops) => {
        const admission = await runEffect(makeProcessStartAdmission());
        const active = new Map<string, number>();
        const maxActive = new Map<string, number>();
        const effects = ops.map((op, index) =>
          admission
            .withThreadLock(
              ThreadId.make(`thread-${op.thread}`),
              Effect.gen(function* () {
                active.set(op.thread, (active.get(op.thread) ?? 0) + 1);
                maxActive.set(
                  op.thread,
                  Math.max(maxActive.get(op.thread) ?? 0, active.get(op.thread) ?? 0),
                );
                yield* Effect.yieldNow;
                active.set(op.thread, (active.get(op.thread) ?? 1) - 1);
                if (op.fail) return yield* Effect.fail(`fail-${index}`);
                return index;
              }),
            )
            .pipe(Effect.result),
        );
        const results = await runEffect(Effect.all(effects, { concurrency: "unbounded" }));
        for (const count of maxActive.values()) expect(count).toBe(1);
        expect(results).toHaveLength(ops.length);
        const successes = results.filter((result) => result._tag === "Success").length;
        expect(successes).toBe(ops.filter((op) => !op.fail).length);
      }),
      { numRuns: 40, seed: 0x51a7_0514 },
    );
  });
});

describe("project-scoped process settings", () => {
  effectIt.effect(
    "resolves project overrides and maps interrogate selection and provider presentation",
    () =>
      Effect.gen(function* () {
        const globalRequirements = { instanceId: "claude", model: "global-req" };
        const globalBuilder = { instanceId: "claude", model: "global-build" };
        const globalInterrogate = { instanceId: "claude", model: "global-interrogate" };
        const layer = Layer.mergeAll(
          Layer.succeed(
            ThreadManagement.ThreadManagementService,
            ThreadManagement.ThreadManagementService.of({
              getThreadShell: () => Effect.die("unused in this test"),
              getProjectThreadRecords: () => Effect.die("unused in this test"),
            } as never),
          ),
          Layer.succeed(
            ProjectService.ProjectService,
            ProjectService.ProjectService.of({
              getShell: () => Effect.die("unused in this test"),
            } as never),
          ),
          Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              getInstance: (instanceId: string) =>
                Effect.succeed(
                  instanceId === "claudeAgent"
                    ? {
                        snapshot: {
                          getSnapshot: Effect.succeed({
                            models: [{ slug: "work-a" }],
                            driver: "claudeAgent",
                            installed: false,
                            status: "error",
                            auth: {
                              status: "unauthenticated",
                              endpoint: "https://api.anthropic.com",
                            },
                            showInteractionModeToggle: false,
                          }),
                        },
                      }
                    : undefined,
                ),
            } as never),
          ),
          Layer.succeed(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              getSettings: Effect.succeed({
                roleModels: "bug-fix: work-a, work-b",
                workflowsEnabled: true,
                providerInstances: {},
                requirementsModelSelection: globalRequirements,
                builderModelSelection: globalBuilder,
                interrogateModelSelection: globalInterrogate,
                projectSettingsOverrides: {
                  "project-1": {
                    roleModels: "bug-fix: work-a, work-c",
                    requirementsModelSelection: { instanceId: "pi", model: "project-req" },
                    builderModelSelection: { instanceId: "pi", model: "project-build" },
                    interrogateModelSelection: { instanceId: "pi", model: "project-interrogate" },
                  },
                },
              }),
            } as never),
          ),
          Layer.succeed(
            ServerConfig.ServerConfig,
            ServerConfig.ServerConfig.of({ providerStatusCacheDir: "/tmp/n9-cache" } as never),
          ),
        );
        const resolved = yield* lookupFromServices().pipe(Effect.provide(layer));
        expect(yield* resolved.settings).toMatchObject({
          roleModels: "bug-fix: work-a, work-b",
          requirementsModelSelection: globalRequirements,
          builderModelSelection: globalBuilder,
          interrogateModelSelection: globalInterrogate,
        });
        const settingsForProject = resolved.settingsForProject;
        expect(settingsForProject).toBeDefined();
        if (settingsForProject === undefined)
          return yield* Effect.die("settingsForProject missing");
        expect(yield* settingsForProject("project-1")).toMatchObject({
          roleModels: "bug-fix: work-a, work-c",
          requirementsModelSelection: { instanceId: "pi", model: "project-req" },
          builderModelSelection: { instanceId: "pi", model: "project-build" },
          interrogateModelSelection: { instanceId: "pi", model: "project-interrogate" },
        });
        expect(yield* settingsForProject("project-2")).toMatchObject({
          roleModels: "bug-fix: work-a, work-b",
          interrogateModelSelection: globalInterrogate,
        });
        expect(yield* resolved.providerSnapshot("claudeAgent")).toMatchObject({
          driver: "claudeAgent",
          installed: false,
          status: "error",
          auth: { status: "unauthenticated", endpoint: "https://api.anthropic.com" },
          showInteractionModeToggle: false,
          presentation: { showInteractionModeToggle: false },
        });
      }),
  );
});

describe("secondary provider usability filtering", () => {
  const isUsable = (state: {
    readonly enabled?: boolean | undefined;
    readonly installed?: boolean | undefined;
    readonly status?: string | undefined;
    readonly authStatus?: string | undefined;
  }) =>
    state.enabled !== false &&
    state.installed !== false &&
    (state.status === undefined || state.status === "ready") &&
    state.authStatus !== "unauthenticated";

  effectIt.effect.each([
    { label: "uninstalled", installed: false, status: "ready", authStatus: "authenticated" },
    { label: "warning", installed: true, status: "warning", authStatus: "authenticated" },
    { label: "error", installed: true, status: "error", authStatus: "authenticated" },
    { label: "disabled", installed: true, status: "disabled", authStatus: "authenticated" },
    {
      label: "unauthenticated",
      installed: true,
      status: "ready",
      authStatus: "unauthenticated",
    },
  ])(
    "never drafts a $label secondary Pi instance as reviewer, override, or escalation target",
    ({ installed, status, authStatus }) =>
      Effect.gen(function* () {
        const enriched = yield* enrichProcessStart(
          input(),
          lookup({
            settings: Effect.succeed({
              roleModels: "bug-fix: work-a, pi-only high",
              workflowsEnabled: true,
              requirementsModelSelection: { instanceId: "pi", model: "default" },
              builderModelSelection: { instanceId: "pi", model: "default" },
              interrogateModelSelection: { instanceId: "pi", model: "default" },
              providerInstances: {
                claude: { driver: "claudeAgent" },
                pi: { driver: "pi" },
              },
            }),
            providerSnapshot: (instanceId) =>
              Effect.succeed(
                instanceId === "claude"
                  ? {
                      driver: "claudeAgent",
                      installed: true,
                      status: "ready",
                      auth: { status: "authenticated", endpoint: "https://api.anthropic.com" },
                      models: [{ slug: "work-a" }, { slug: "work-b" }],
                    }
                  : instanceId === "pi"
                    ? {
                        driver: "pi",
                        installed,
                        status,
                        auth: { status: authStatus },
                        models: [{ slug: "default" }, { slug: "pi-only" }],
                      }
                    : null,
              ),
          }),
        );
        expect(enriched.payload).toMatchObject({
          clarifierModel: shellSelection,
          builderModel: shellSelection,
        });
        expect(enriched.payload).not.toHaveProperty("strongerModel");
        expect(reviewersOf(enriched)).toEqual([
          { vendor: "anthropic", instanceId: "claude", model: "work-a" },
          { vendor: "anthropic", instanceId: "claude", model: "work-b" },
        ]);
      }),
  );

  effectIt.effect("keeps partial snapshots usable and preserves the own fallback instance", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "bug-fix: work-a, work-b high",
            workflowsEnabled: true,
            requirementsModelSelection: { instanceId: "claude", model: "work-a" },
            builderModelSelection: { instanceId: "claude", model: "work-b" },
            providerInstances: {
              claude: { driver: "claudeAgent" },
              pi: { driver: "pi" },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed(
              instanceId === "claude"
                ? {
                    driver: "claudeAgent",
                    installed: true,
                    status: "ready",
                    auth: { status: "unauthenticated", endpoint: "https://api.anthropic.com" },
                    models: [{ slug: "work-a" }, { slug: "work-b" }],
                  }
                : instanceId === "pi"
                  ? {
                      driver: "pi",
                      auth: { endpoint: "https://api.deepseek.com" },
                      models: [{ slug: "deepseek" }],
                    }
                  : null,
            ),
        }),
      );
      expect(enriched.payload).toMatchObject({
        clarifierModel: { instanceId: "claude", model: "work-a" },
        builderModel: { instanceId: "claude", model: "work-b" },
        strongerModel: { instanceId: "claude", model: "work-b" },
      });
      expect(reviewersOf(enriched)).toEqual([
        { vendor: "anthropic", instanceId: "claude", model: "work-a" },
        { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
      ]);
    }),
  );

  it("∀ secondary provider health states: only usable secondaries enter reviewers, overrides, or escalation", async () => {
    const stateArb = fc.record({
      installed: fc.constantFrom(true, false, undefined),
      status: fc.constantFrom("ready", "warning", "error", "disabled", undefined),
      authStatus: fc.constantFrom("authenticated", "unauthenticated", "unknown", undefined),
      overrideRole: fc.constantFrom("requirements", "builder", "interrogate", "escalation"),
    });
    await fc.assert(
      fc.asyncProperty(stateArb, async (sample) => {
        const piUsable = isUsable(sample);
        const enriched = await runEffect(
          enrichProcessStart(
            input(),
            lookup({
              settings: Effect.succeed({
                roleModels:
                  sample.overrideRole === "escalation" ? "bug-fix: work-a, pi-strong high" : "",
                workflowsEnabled: true,
                ...(sample.overrideRole === "requirements"
                  ? { requirementsModelSelection: { instanceId: "pi", model: "default" } }
                  : {}),
                ...(sample.overrideRole === "builder"
                  ? { builderModelSelection: { instanceId: "pi", model: "default" } }
                  : {}),
                ...(sample.overrideRole === "interrogate"
                  ? { interrogateModelSelection: { instanceId: "pi", model: "default" } }
                  : {}),
                providerInstances: {
                  claude: { driver: "claudeAgent" },
                  pi: { driver: "pi" },
                },
              }),
              providerSnapshot: (instanceId) =>
                Effect.succeed(
                  instanceId === "claude"
                    ? {
                        driver: "claudeAgent",
                        installed: true,
                        status: "ready",
                        auth: { status: "authenticated", endpoint: "https://api.anthropic.com" },
                        models: [{ slug: "work-a" }, { slug: "work-b" }],
                      }
                    : instanceId === "pi"
                      ? {
                          driver: "pi",
                          ...(sample.installed === undefined
                            ? {}
                            : { installed: sample.installed }),
                          ...(sample.status === undefined ? {} : { status: sample.status }),
                          auth:
                            sample.authStatus === undefined ? {} : { status: sample.authStatus },
                          models: [{ slug: "default" }, { slug: "pi-strong" }],
                        }
                      : null,
                ),
            }),
          ),
        );
        const payload = enriched.payload as {
          readonly clarifierModel?: { readonly instanceId: string };
          readonly builderModel?: { readonly instanceId: string };
          readonly strongerModel?: { readonly instanceId: string };
        };
        const reviewers = reviewersOf(enriched);

        if (!piUsable) {
          expect(reviewers.some((seat) => seat.instanceId === "pi")).toBe(false);
          expect(payload.clarifierModel?.instanceId).toBe("claude");
          expect(payload.builderModel?.instanceId).toBe("claude");
          expect(payload.strongerModel).toBeUndefined();
          return;
        }

        if (sample.overrideRole === "interrogate") {
          expect(reviewers[0]?.instanceId).toBe("pi");
          return;
        }
        expect(reviewers[1]?.instanceId).toBe("pi");
        if (sample.overrideRole === "requirements") {
          expect(payload.clarifierModel?.instanceId).toBe("pi");
        } else if (sample.overrideRole === "builder") {
          expect(payload.builderModel?.instanceId).toBe("pi");
        } else if (sample.overrideRole === "escalation") {
          expect(payload.strongerModel?.instanceId).toBe("pi");
        }
      }),
      { numRuns: 100, seed: 0x2f18_d4a9 },
    );
  });

  effectIt.effect("fails escalation over to a healthy sibling when ownInstanceId is errored", () =>
    Effect.gen(function* () {
      const enriched = yield* enrichProcessStart(
        input(),
        lookup({
          settings: Effect.succeed({
            roleModels: "bug-fix: work-a, work-b high",
            workflowsEnabled: true,
            providerInstances: {
              claude: { driver: "claudeAgent" },
              pi: { driver: "pi" },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed(
              instanceId === "claude"
                ? {
                    driver: "claudeAgent",
                    installed: true,
                    status: "error",
                    auth: { status: "authenticated", endpoint: "https://api.anthropic.com" },
                    models: [{ slug: "work-a" }, { slug: "work-b" }],
                  }
                : instanceId === "pi"
                  ? {
                      driver: "pi",
                      installed: true,
                      status: "ready",
                      auth: { status: "authenticated", endpoint: "https://api.deepseek.com" },
                      models: [{ slug: "work-b" }],
                    }
                  : null,
            ),
        }),
      );
      expect(enriched.payload).toMatchObject({
        strongerModel: { instanceId: "pi", model: "work-b" },
      });
    }),
  );
});
