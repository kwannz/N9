// 职责：守住角色表/需求模型到分类端点的解析、N9 Harness 与通用 Provider 分类适配器。
// 边界：纯解析测试与假 fetch/假文本生成测试，不触真实网络；分类调用本身由 autoRoute 注入假分类器覆盖。
// 不变量：解析不到就不路由，绝不把任务发给未登记的端点或模型；强制模式始终使用 ROUTE_SYSTEM_FORCED。

import type { ServerSettings } from "@n9tools/contracts";
import { ProviderDriverKind, ProviderInstanceId } from "@n9tools/contracts";
import { T4_HARNESS_DRIVER_KIND } from "@n9tools/provider-t4/settings";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  classifierTargetFor,
  makeFallbackProcessClassifier,
  makeProcessClassifier,
  ProcessClassifierError,
  resolveProcessClassifierTarget,
  type ProcessClassifierTargetSettings,
} from "./classifier.ts";
import { ROUTE_SYSTEM, ROUTE_SYSTEM_FORCED, routePrompt } from "./router.ts";

const model = "deepseek-flash";
const harnessConfig = {
  enabled: true,
  baseUrl: "https://api.deepseek.com",
  protocol: "openai-chat",
  apiKey: "secret-key",
  customModels: [model],
} as const;

const settings = (input: {
  readonly roleModels?: string;
  readonly t4HarnessEnabled?: boolean;
  readonly driver?: ProviderDriverKind;
  readonly config?: unknown;
}): Pick<ServerSettings, "roleModels" | "t4HarnessEnabled" | "providerInstances"> => ({
  roleModels: input.roleModels ?? `judgment and prose: ${model}`,
  t4HarnessEnabled: input.t4HarnessEnabled ?? true,
  providerInstances: {
    [ProviderInstanceId.make("harness")]: {
      driver: input.driver ?? T4_HARNESS_DRIVER_KIND,
      enabled: true,
      config: input.config ?? harnessConfig,
    },
  },
});

const targetSettings = (input: {
  readonly roleModels?: string;
  readonly providerInstances?: Readonly<
    Record<
      string,
      { readonly driver: string; readonly enabled?: boolean; readonly config?: unknown }
    >
  >;
  readonly requirementsModelSelection?: {
    readonly instanceId: string;
    readonly model: string;
  } | null;
}): ProcessClassifierTargetSettings => {
  const providerInstances = Object.fromEntries(
    Object.entries(
      input.providerInstances ?? {
        harness: { driver: T4_HARNESS_DRIVER_KIND, enabled: true },
        codex: { driver: "codex", enabled: true },
      },
    ).map(([instanceId, config]) => [
      ProviderInstanceId.make(instanceId),
      { ...config, driver: ProviderDriverKind.make(config.driver) },
    ]),
  );
  return {
    roleModels: input.roleModels ?? "",
    providerInstances,
    ...(input.requirementsModelSelection === undefined
      ? {}
      : { requirementsModelSelection: input.requirementsModelSelection }),
  } as ProcessClassifierTargetSettings;
};

describe("process classifier target", () => {
  it("resolves the judgment model on an enabled N9 Harness instance", () => {
    const resolved = classifierTargetFor(settings({}), model);
    expect(resolved?.instanceId).toBe("harness");
    expect(resolved?.target).toMatchObject({
      baseUrl: "https://api.deepseek.com",
      protocol: "openai-chat",
      model,
      apiKey: "secret-key",
    });
    expect(makeProcessClassifier(settings({}))?.model).toBe(model);
  });

  it("prefers the thread's own instance when both serve the model", () => {
    const base = settings({});
    const both = {
      ...base,
      providerInstances: {
        other: {
          driver: T4_HARNESS_DRIVER_KIND,
          enabled: true,
          config: harnessConfig,
        },
        ...base.providerInstances,
      },
    };
    expect(classifierTargetFor(both, model, ProviderInstanceId.make("other"))?.instanceId).toBe(
      "other",
    );
  });

  it("refuses when the Labs toggle is off, the model is absent, or the role is empty", () => {
    expect(classifierTargetFor(settings({ t4HarnessEnabled: false }), model)).toBeUndefined();
    expect(classifierTargetFor(settings({}), "another-model")).toBeUndefined();
    expect(
      classifierTargetFor(settings({ driver: ProviderDriverKind.make("codex") }), model),
    ).toBeUndefined();
    expect(makeProcessClassifier(settings({ roleModels: "" }))).toBeUndefined();
  });
});

describe("process classifier adapters", () => {
  effectIt.effect("switches makeProcessClassifier to the forced system prompt", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          choices: [{ message: { content: "feature" } }],
          usage: { total_tokens: 4 },
        });
      });
      vi.stubGlobal("fetch", upstream);
      try {
        const classifier = makeProcessClassifier(settings({}));
        expect(classifier).toBeDefined();
        if (classifier === undefined) return yield* Effect.die("classifier missing");

        const forced = yield* classifier.classify("ship the login fix", {
          disallowDirect: true,
        });
        expect(forced).toBe("feature");
        expect(bodies[0]).toMatchObject({
          model,
          max_tokens: 16,
          messages: [
            { role: "system", content: ROUTE_SYSTEM_FORCED },
            { role: "user", content: routePrompt("ship the login fix") },
          ],
        });

        const normal = yield* classifier.classify("ship the login fix");
        expect(normal).toBe("feature");
        expect(bodies[1]).toMatchObject({
          messages: [
            { role: "system", content: ROUTE_SYSTEM },
            { role: "user", content: routePrompt("ship the login fix") },
          ],
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }),
  );

  effectIt.effect("makeProcessClassifier honors the constructor disallowDirect flag", () =>
    Effect.gen(function* () {
      const systems: Array<string> = [];
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
        };
        systems.push(body.messages.find((message) => message.role === "system")?.content ?? "");
        return Response.json({ choices: [{ message: { content: "bug-fix" } }] });
      });
      vi.stubGlobal("fetch", upstream);
      try {
        const classifier = makeProcessClassifier(settings({}), undefined, true);
        if (classifier === undefined) return yield* Effect.die("classifier missing");
        expect(yield* classifier.classify("fix it")).toBe("bug-fix");
        expect(systems[0]).toBe(ROUTE_SYSTEM_FORCED);
      } finally {
        vi.unstubAllGlobals();
      }
    }),
  );

  effectIt.effect("makeFallbackProcessClassifier picks the prompt and forwards text args", () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly system: string;
        readonly prompt: string;
        readonly maxTokens: number;
      }> = [];
      const classifier = makeFallbackProcessClassifier({
        model: "judge",
        invokeText: (args) => {
          calls.push(args);
          return Effect.succeed("feature");
        },
      });
      expect(classifier.model).toBe("judge");
      expect(yield* classifier.classify("  fix the loop  ")).toBe("feature");
      expect(yield* classifier.classify("fix the loop", { disallowDirect: true })).toBe("feature");
      expect(calls).toEqual([
        { system: ROUTE_SYSTEM, prompt: routePrompt("fix the loop"), maxTokens: 16 },
        { system: ROUTE_SYSTEM_FORCED, prompt: routePrompt("fix the loop"), maxTokens: 16 },
      ]);

      const forced = makeFallbackProcessClassifier({
        model: "judge",
        disallowDirect: true,
        invokeText: (args) => {
          calls.push(args);
          return Effect.succeed("direct");
        },
      });
      expect(yield* forced.classify("fix the loop")).toBe("direct");
      expect(yield* forced.classify("fix the loop", { disallowDirect: false })).toBe("direct");
      expect(calls.slice(2)).toEqual([
        { system: ROUTE_SYSTEM_FORCED, prompt: routePrompt("fix the loop"), maxTokens: 16 },
        { system: ROUTE_SYSTEM, prompt: routePrompt("fix the loop"), maxTokens: 16 },
      ]);
    }),
  );

  effectIt.effect("makeFallbackProcessClassifier propagates ProcessClassifierError", () =>
    Effect.gen(function* () {
      const failure = new ProcessClassifierError({ message: "endpoint down" });
      const classifier = makeFallbackProcessClassifier({
        model: "judge",
        invokeText: () => Effect.fail(failure),
      });
      const caught = yield* classifier
        .classify("fix the loop")
        .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }));
      expect(caught).toBe(failure);
      expect(caught?.message).toBe("endpoint down");
    }),
  );
});

describe("resolveProcessClassifierTarget", () => {
  it("prefers requirementsModelSelection when its instance is enabled", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          requirementsModelSelection: { instanceId: "codex", model: "req-model" },
          roleModels: "judgment and prose: judge-a",
        }),
        { instanceId: "harness", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "codex", model: "req-model", source: "requirements" });
  });

  it("falls back to roleModels when the requirements instance is missing or disabled", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          requirementsModelSelection: { instanceId: "missing", model: "req-model" },
          roleModels: "judgment and prose: judge-a",
        }),
        { instanceId: "harness", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "harness", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          requirementsModelSelection: { instanceId: "disabled", model: "req-model" },
          providerInstances: {
            disabled: { driver: "codex", enabled: false },
            harness: { driver: T4_HARNESS_DRIVER_KIND, enabled: true },
          },
          roleModels: "judgment and prose: judge-a",
        }),
        { instanceId: "disabled", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "harness", model: "judge-a", source: "roleModels" });
  });

  it("uses roleModels on the thread instance when enabled, otherwise first enabled instance", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            first: { driver: "codex", enabled: true },
            thread: { driver: T4_HARNESS_DRIVER_KIND, enabled: true },
          },
        }),
        { instanceId: "thread", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "thread", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            disabled: { driver: "codex", enabled: false },
            second: { driver: T4_HARNESS_DRIVER_KIND, enabled: true },
          },
        }),
        { instanceId: "disabled", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "second", model: "judge-a", source: "roleModels" });
  });

  it("falls back to the thread selection when no requirements or role model instance resolves", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "",
          providerInstances: {
            disabled: { driver: "codex", enabled: false },
            thread: { driver: T4_HARNESS_DRIVER_KIND, enabled: true },
          },
        }),
        { instanceId: "thread", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "thread", model: "thread-model", source: "thread" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            disabled: { driver: "codex", enabled: false },
            codex: { driver: "codex", enabled: false },
            claudeAgent: { driver: "claudeAgent", enabled: false },
          },
        }),
        { instanceId: "harness", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "harness", model: "thread-model", source: "thread" });
  });

  it("scans unconfigured default instances after configured instances for roleModels fallback", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            disabled: { driver: "codex", enabled: false },
          },
        }),
      ),
    ).toEqual({ instanceId: "codex", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            disabled: { driver: "codex", enabled: false },
            codex: { driver: "codex", enabled: false },
          },
        }),
      ),
    ).toEqual({ instanceId: "claudeAgent", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            configured: { driver: T4_HARNESS_DRIVER_KIND, enabled: true },
          },
        }),
      ),
    ).toEqual({ instanceId: "configured", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            codex: { driver: "codex", enabled: false },
            claudeAgent: {
              driver: "claudeAgent",
              enabled: true,
              config: { enabled: false },
            },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("treats unconfigured default codex and claudeAgent instances as enabled", () => {
    for (const [instanceId, selectionModel] of [
      ["codex", "gpt-5"],
      ["claudeAgent", "claude-opus"],
    ] as const) {
      expect(
        resolveProcessClassifierTarget(
          targetSettings({
            providerInstances: {},
            requirementsModelSelection: { instanceId, model: selectionModel },
          }),
        ),
      ).toEqual({ instanceId, model: selectionModel, source: "requirements" });
    }

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          providerInstances: {},
          roleModels: "judgment and prose: judge-a",
        }),
        { instanceId: "claudeAgent", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "claudeAgent", model: "judge-a", source: "roleModels" });
  });

  it("rejects nested config.enabled false and unknown missing instances", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          requirementsModelSelection: { instanceId: "codex", model: "req-model" },
          roleModels: "judgment and prose: judge-a",
          providerInstances: {
            codex: { driver: "codex", enabled: true, config: { enabled: false } },
            claudeAgent: { driver: "claudeAgent", enabled: true },
          },
        }),
        { instanceId: "codex", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "claudeAgent", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          requirementsModelSelection: { instanceId: "missing", model: "req-model" },
          roleModels: "judgment and prose: judge-a",
          providerInstances: {},
        }),
        { instanceId: "codex", model: "thread-model" },
      ),
    ).toEqual({ instanceId: "codex", model: "judge-a", source: "roleModels" });

    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          providerInstances: {
            claudeAgent: {
              driver: "claudeAgent",
              enabled: true,
              config: { enabled: false },
            },
          },
        }),
        { instanceId: "claudeAgent", model: "thread-model" },
      ),
    ).toBeUndefined();
  });

  it("rejects disabled or empty thread selections and returns undefined when nothing resolves", () => {
    expect(
      resolveProcessClassifierTarget(
        targetSettings({
          providerInstances: { disabled: { driver: "codex", enabled: false } },
        }),
        { instanceId: "disabled", model: "thread-model" },
      ),
    ).toBeUndefined();
    expect(
      resolveProcessClassifierTarget(targetSettings({ providerInstances: {} }), {
        instanceId: "",
        model: "thread-model",
      }),
    ).toBeUndefined();
    expect(
      resolveProcessClassifierTarget(targetSettings({ providerInstances: {} })),
    ).toBeUndefined();
  });

  it("∀ instance configs: roleModels fallback picks configured instances before default codex/claudeAgent", () => {
    const entryArb = fc.record({
      present: fc.boolean(),
      enabled: fc.option(fc.boolean(), { nil: undefined }),
      nestedEnabled: fc.option(fc.boolean(), { nil: undefined }),
    });
    const sampleArb = fc.record({
      configured: entryArb,
      codex: entryArb,
      claudeAgent: entryArb,
    });
    const buildEntry = (
      instanceId: string,
      entry: {
        present: boolean;
        enabled?: boolean | undefined;
        nestedEnabled?: boolean | undefined;
      },
    ) =>
      entry.present
        ? {
            [instanceId]: {
              driver: instanceId === "codex" ? "codex" : instanceId,
              ...(entry.enabled === undefined ? {} : { enabled: entry.enabled }),
              ...(entry.nestedEnabled === undefined
                ? {}
                : { config: { enabled: entry.nestedEnabled } }),
            },
          }
        : {};
    const effectiveEnabled = (
      instanceId: "configured" | "codex" | "claudeAgent",
      entry: {
        present: boolean;
        enabled?: boolean | undefined;
        nestedEnabled?: boolean | undefined;
      },
    ): boolean => {
      if (entry.present) return entry.enabled !== false && entry.nestedEnabled !== false;
      return instanceId === "codex" || instanceId === "claudeAgent";
    };
    fc.assert(
      fc.property(sampleArb, (sample) => {
        const providerInstances = {
          ...buildEntry("configured", sample.configured),
          ...buildEntry("codex", sample.codex),
          ...buildEntry("claudeAgent", sample.claudeAgent),
        };
        const candidates = [
          ...(sample.configured.present ? [["configured", sample.configured] as const] : []),
          ...(sample.codex.present ? [["codex", sample.codex] as const] : []),
          ...(sample.claudeAgent.present ? [["claudeAgent", sample.claudeAgent] as const] : []),
          ...(!sample.codex.present ? [["codex", sample.codex] as const] : []),
          ...(!sample.claudeAgent.present ? [["claudeAgent", sample.claudeAgent] as const] : []),
        ];
        const expectedInstance = candidates.find(([instanceId, entry]) =>
          effectiveEnabled(instanceId, entry),
        )?.[0];
        const expected =
          expectedInstance === undefined
            ? undefined
            : {
                instanceId: expectedInstance,
                model: "judge-a",
                source: "roleModels" as const,
              };
        expect(
          resolveProcessClassifierTarget(
            targetSettings({
              roleModels: "judgment and prose: judge-a",
              providerInstances,
            }),
          ),
        ).toEqual(expected);
      }),
      { numRuns: 120, seed: 0x51a7_0511 },
    );
  });

  it("∀ requirement selections: an absent default codex/claudeAgent is enabled and any disabled config is refused", () => {
    const sampleArb = fc.record({
      instanceId: fc.constantFrom("codex", "claudeAgent", "missing", "claude"),
      model: fc.constantFrom("judge-a", "gpt-5", ""),
      present: fc.boolean(),
      topEnabled: fc.option(fc.boolean(), { nil: undefined }),
      nestedEnabled: fc.option(fc.boolean(), { nil: undefined }),
    });
    fc.assert(
      fc.property(sampleArb, (sample) => {
        const providerInstances = sample.present
          ? {
              [sample.instanceId]: {
                driver: sample.instanceId === "claude" ? "claudeAgent" : sample.instanceId,
                ...(sample.topEnabled === undefined ? {} : { enabled: sample.topEnabled }),
                ...(sample.nestedEnabled === undefined
                  ? {}
                  : { config: { enabled: sample.nestedEnabled } }),
              },
            }
          : {};
        const expectedEnabled = sample.present
          ? sample.topEnabled !== false && sample.nestedEnabled !== false
          : sample.instanceId === "codex" || sample.instanceId === "claudeAgent";
        const expected =
          sample.model.trim() !== "" && expectedEnabled
            ? { instanceId: sample.instanceId, model: sample.model, source: "requirements" }
            : undefined;
        expect(
          resolveProcessClassifierTarget(
            targetSettings({
              providerInstances,
              requirementsModelSelection: { instanceId: sample.instanceId, model: sample.model },
            }),
          ),
        ).toEqual(expected);
      }),
      { numRuns: 120, seed: 0x51a7_0504 },
    );
  });
});
