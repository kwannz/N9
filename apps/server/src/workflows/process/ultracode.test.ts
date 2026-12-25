// 职责：守护 Ultracode 画像：描述符门控、feature 阶段展开、降级提示与路由不取 direct。
// 边界：纯逻辑加一次真实选项校验；不启动 workflow 引擎、不调用模型。
// 核心不变量：没有布尔描述符或选择非 true 时画像关闭；Workflows 关闭只降级不展开。

import { it as effectIt } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
  type ProviderOptionSelection,
  type ServerProvider,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { validateModelOptions } from "../../mcp/OrchestratorMcpService.ts";
import { bugFix } from "../builtin/playbooks/bugFix.ts";
import { feature } from "../builtin/playbooks/feature.ts";
import { refactoring } from "../builtin/playbooks/refactoring.ts";
import { routeTask } from "./router.ts";
import {
  type UltracodeProfile,
  type UltracodeProfileInput,
  ULTRACODE_OPTION_ID,
  ULTRACODE_WORKFLOWS_OFF_NOTICE,
  expandFeaturePhases,
  ultracodeProfile,
} from "./ultracode.ts";

const capabilitiesWithUltracode: ModelCapabilities = {
  optionDescriptors: [{ id: ULTRACODE_OPTION_ID, label: "Ultracode", type: "boolean" }],
};

const capabilitiesWithThinking: ModelCapabilities = {
  optionDescriptors: [
    { id: "thinking", label: "Thinking", type: "select", options: [{ id: "high", label: "High" }] },
  ],
};

const selected: ReadonlyArray<ProviderOptionSelection> = [{ id: ULTRACODE_OPTION_ID, value: true }];

const settings = (overrides: Partial<UltracodeProfileInput> = {}): UltracodeProfileInput => ({
  capabilities: capabilitiesWithUltracode,
  options: selected,
  workflowsEnabled: true,
  ...overrides,
});

describe("ultracode profile", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly input: UltracodeProfileInput;
    readonly kind: UltracodeProfile["kind"];
  }> = [
    {
      name: "off without the boolean descriptor",
      input: settings({ capabilities: capabilitiesWithThinking }),
      kind: "off",
    },
    {
      name: "off when the selection is false",
      input: settings({ options: [{ id: ULTRACODE_OPTION_ID, value: false }] }),
      kind: "off",
    },
    {
      name: "off when the selection is a string",
      input: settings({ options: [{ id: ULTRACODE_OPTION_ID, value: "true" }] }),
      kind: "off",
    },
    {
      name: "is active when the legacy effort level is ultracode",
      input: settings({ options: [{ id: "effort", value: "ultracode" }] }),
      kind: "active",
    },
    {
      name: "lets an explicit false override the legacy effort level",
      input: settings({
        options: [
          { id: "effort", value: "ultracode" },
          { id: ULTRACODE_OPTION_ID, value: false },
        ],
      }),
      kind: "off",
    },
    {
      name: "follows a boolean descriptor that defaults to on",
      input: settings({
        capabilities: {
          optionDescriptors: [
            { id: ULTRACODE_OPTION_ID, label: "Ultracode", type: "boolean", currentValue: true },
          ],
        },
        options: undefined,
      }),
      kind: "active",
    },
    {
      name: "lets an explicit false override a descriptor that defaults to on",
      input: settings({
        capabilities: {
          optionDescriptors: [
            { id: ULTRACODE_OPTION_ID, label: "Ultracode", type: "boolean", currentValue: true },
          ],
        },
        options: [{ id: ULTRACODE_OPTION_ID, value: false }],
      }),
      kind: "off",
    },
    {
      name: "degrades with a notice when Workflows are off",
      input: settings({ workflowsEnabled: false }),
      kind: "degraded",
    },
    {
      name: "active with arena by default",
      input: settings(),
      kind: "active",
    },
    {
      name: "active with swarm when the caller picks slice-parallel work",
      input: settings({ implementation: "swarm" }),
      kind: "active",
    },
  ] as const;

  it.each(cases)("$name", (testCase) => {
    const profile = ultracodeProfile(testCase.input);
    expect(profile.kind).toBe(testCase.kind);
    if (profile.kind === "degraded") {
      expect(profile.notice).toBe(ULTRACODE_WORKFLOWS_OFF_NOTICE);
      expect(profile.notice).toContain("delegate_task");
      expect(profile.notice).toContain("Workflows");
    }
    if (profile.kind === "active") {
      expect(profile.route.avoidDirect).toBe(true);
      expect(profile.verification).toEqual({ gate: "interrogate", reviewers: 2 });
      expect(profile.childOptions).toEqual(selected);
    }
  });

  it("keeps the chosen implementation strategy", () => {
    const arena = ultracodeProfile(settings());
    const swarm = ultracodeProfile(settings({ implementation: "swarm" }));
    expect(arena.kind === "active" ? arena.implementation : null).toBe("arena");
    expect(swarm.kind === "active" ? swarm.implementation : null).toBe("swarm");
  });
});

describe("feature phase expansion", () => {
  it.each(["arena", "swarm"] as const)(
    "runs the implement phase as %s and forces interrogate on verify",
    (implementation) => {
      const profile = ultracodeProfile(settings({ implementation }));
      if (profile.kind !== "active") throw new Error("expected an active profile");
      const expanded = expandFeaturePhases(feature.phases, profile);

      expect(expanded.map((phase) => phase.id)).toEqual([
        "design",
        "throughput",
        implementation,
        "verify",
        "report",
      ]);
      const verify = expanded.find((phase) => phase.id === "verify");
      expect(verify?.gates).toContainEqual({ kind: "interrogate", reviewers: 2 });
      expect(verify?.gates.filter((gate) => gate.kind === "evidence")).toHaveLength(1);
      expect(verify?.gates.filter((gate) => gate.kind === "script")).toHaveLength(1);

      const implement = feature.phases.find((phase) => phase.id === "implement");
      const expandedImplement = expanded.find((phase) => phase.id === implementation);
      expect(expandedImplement?.gates).toEqual(implement?.gates);
      expect(expandedImplement?.returns).toBe(implement?.returns);

      // The expansion reuses the existing briefs verbatim, so it adds no model-visible text.
      const originalBriefs = new Set(feature.phases.map((phase) => phase.brief));
      for (const phase of expanded) expect(originalBriefs.has(phase.brief)).toBe(true);
    },
  );

  it("leaves phase lists without an implementation or verification id unchanged", () => {
    const profile = ultracodeProfile(settings());
    if (profile.kind !== "active") throw new Error("expected an active profile");
    const phases = feature.phases.filter((phase) => phase.id === "design");
    expect(expandFeaturePhases(phases, profile)).toEqual(phases);
  });

  it("expands a refactoring run: migrate becomes arena and value forces interrogate", () => {
    const profile = ultracodeProfile(settings());
    if (profile.kind !== "active") throw new Error("expected an active profile");
    const expanded = expandFeaturePhases(refactoring.phases, profile);

    expect(expanded.map((phase) => phase.id)).toEqual([
      "pin",
      "target",
      "arena",
      "value",
      "report",
    ]);
    // 迁移阶段的 pin/script 门禁原样保留。
    const migrate = refactoring.phases.find((phase) => phase.id === "migrate");
    const expandedMigrate = expanded.find((phase) => phase.id === "arena");
    expect(expandedMigrate?.gates).toEqual(migrate?.gates);
    // 价值确认仍然由人回答，同时追加画像要求的对抗评审。
    const value = expanded.find((phase) => phase.id === "value");
    expect(value?.gates.filter((gate) => gate.kind === "human")).toHaveLength(1);
    expect(value?.gates).toContainEqual({ kind: "interrogate", reviewers: 2 });
  });

  it("expands a bug-fix run: fix becomes arena and adversarial keeps two reviewers", () => {
    const profile = ultracodeProfile(settings());
    if (profile.kind !== "active") throw new Error("expected an active profile");
    const expanded = expandFeaturePhases(bugFix.phases, profile);

    expect(expanded.map((phase) => phase.id)).toEqual([
      "reproduce",
      "locate",
      "arena",
      "adversarial",
      "report",
    ]);
    const adversarial = expanded.find((phase) => phase.id === "adversarial");
    expect(adversarial?.gates).toEqual([{ kind: "interrogate", reviewers: 2 }]);
  });
});

describe("ultracode routing", () => {
  it("retries once, then falls back to a normal turn when the answer stays direct", () => {
    const attempts: Array<number> = [];
    const decision = routeTask(
      "rework the checkout flow",
      (attempt) => {
        attempts.push(attempt);
        return "direct";
      },
      { avoidDirect: true },
    );
    expect(attempts).toEqual([1, 2]);
    // direct is a legal enum answer (plan D7): once the retry also reads direct, the message
    // must run as an ordinary turn instead of being dropped for a person to re-send.
    expect(decision).toEqual({
      kind: "classified",
      route: "direct",
      task: "rework the checkout flow",
    });
  });

  it("takes a valid process route from the second attempt", () => {
    const decision = routeTask(
      "rework the checkout flow",
      (attempt) => (attempt === 1 ? "direct" : "feature"),
      { avoidDirect: true },
    );
    expect(decision).toEqual({
      kind: "classified",
      route: "feature",
      task: "rework the checkout flow",
    });
  });

  it("keeps explicit commands and still allows direct without Ultracode", () => {
    expect(
      routeTask("/feature rework the checkout flow", () => "direct", { avoidDirect: true }),
    ).toEqual({
      kind: "explicit",
      route: "feature",
      task: "rework the checkout flow",
    });
    expect(routeTask("rename a local variable", () => "direct").kind).toBe("classified");
  });
});

describe("delegation validation", () => {
  const model = "claude-sonnet-5-5";
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: "2026-12-13T00:00:00.000Z",
    models: [
      {
        slug: model,
        name: "Claude Sonnet",
        isCustom: true,
        capabilities: capabilitiesWithUltracode,
      },
    ],
    slashCommands: [],
    skills: [],
  };

  effectIt.effect("accepts the boolean descriptor and hands it to child tasks", () =>
    Effect.gen(function* () {
      expect(yield* validateModelOptions(provider, model, selected)).toEqual(selected);

      const profile = ultracodeProfile(settings());
      if (profile.kind !== "active") throw new Error("expected an active profile");
      expect(yield* validateModelOptions(provider, model, profile.childOptions)).toEqual([
        { id: ULTRACODE_OPTION_ID, value: true },
      ]);
    }),
  );

  effectIt.effect("rejects a non-boolean value for the boolean descriptor", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        validateModelOptions(provider, model, [{ id: ULTRACODE_OPTION_ID, value: "true" }]),
      );
      expect(error.message).toContain("expects a boolean value");
    }),
  );

  effectIt.effect("rejects the option when the model does not advertise it", () =>
    Effect.gen(function* () {
      const withoutUltracode: ServerProvider = {
        ...provider,
        models: [{ ...provider.models[0]!, capabilities: capabilitiesWithThinking }],
      };
      const error = yield* Effect.flip(validateModelOptions(withoutUltracode, model, selected));
      expect(error.message).toContain("Unknown option ultracode");
    }),
  );
});
