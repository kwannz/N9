// 职责：守住流程启动的模型准入与查找服务映射：clarifier/builder 模型回退、伪造字段剥离与 workspaceRoot。
// 边界：假查找与服务层测试，不查真实数据库、不启引擎。
// 核心不变量：候选实例缺失/禁用/不可用/C 档时安全回退到线程模型；服务端写入字段永远覆盖客户端值。

import { it as effectIt } from "@effect/vitest";
import { ProjectId, ProviderInstanceId } from "@t4tools/contracts";
import { T4_HARNESS_DRIVER_KIND } from "@t4tools/provider-t4/settings";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { enrichProcessStart, lookupFromServices, type ProcessStartLookup } from "./startGuards.ts";

// oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each admission sample is a pure injected effect.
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
        driver: T4_HARNESS_DRIVER_KIND,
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
                ? T4_HARNESS_DRIVER_KIND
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
                driver: T4_HARNESS_DRIVER_KIND,
                config: { baseUrl: "http://x", protocol: "openai" },
              },
            },
          }),
          providerSnapshot: (instanceId) =>
            Effect.succeed({
              driver: instanceId === "harness" ? T4_HARNESS_DRIVER_KIND : "anthropic",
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
          ServerConfig.ServerConfig.of({ providerStatusCacheDir: "/tmp/t4-cache" } as never),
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
