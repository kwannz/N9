// 职责：P76 准入的单元测试：门禁真值表、C11 缓存失效，以及“只会写语法错误脚本的假模型”。
// 边界：假模型只返回脚本文本；预检、运行时与替身代理都是仓库里的真实实现。
// 不变量：C11 缺席或失败都拿不到工具；缓存只在实例、端点与模型都匹配时复用。

import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@n9tools/contracts";
import {
  admitDynamicWorkflow,
  evaluateC11,
  type C11Observation,
} from "@n9tools/harness-core/conformance/dynamicWorkflow";
import { t4HarnessEndpointIdentity } from "@n9tools/provider-t4/server";
import type { AgentPort } from "@n9tools/dynamic-workflow/hooks";
import { runWorkflow } from "@n9tools/dynamic-workflow/runtime";
import { preflight } from "@n9tools/dynamic-workflow/preflight";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { BUILT_IN_DRIVERS } from "../../../provider/builtInDrivers.ts";
import {
  dynamicWorkflowAdmissionCachePath,
  dynamicWorkflowEndpointIdentityFromConfig,
  dynamicWorkflowGate,
  dynamicWorkflowInstanceConfig,
  dynamicWorkflowInstanceConfigDigest,
  dynamicWorkflowThreadAdmission,
  readDynamicWorkflowAdmission,
  writeDynamicWorkflowAdmission,
} from "./admission.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const T4_HARNESS = ProviderDriverKind.make("t4");
const ACP = ProviderDriverKind.make("acpRegistry");

const VERDICTS = ["pass", "fail", undefined] as const;
const DRIVERS = [
  ["claudeAgent", CLAUDE],
  ["codex", CODEX],
  ["t4", T4_HARNESS],
  ["acpRegistry", ACP],
  ["unknown", undefined],
] as const;

/** 只有 N9 Harness 看 C11；其余驱动没有探针，开关与驱动已知就准入（D14 覆写含 Claude）。 */
const expectedAdmission = (
  workflowsEnabled: boolean,
  driver: ProviderDriverKind | undefined,
  verdict: (typeof VERDICTS)[number],
): boolean =>
  workflowsEnabled && driver !== undefined && (driver !== T4_HARNESS || verdict === "pass");

describe("dynamic workflow gate", () => {
  it("is closed while Labs is off, whatever the driver", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: false, driver: CODEX, verdict: "pass" }).admitted,
    ).toBe(false);
  });

  // D14 覆写：Claude 线程与其它驱动同一条规则，Labs 打开就准入。
  it("admits Claude-driven threads once Labs is on (D14 override)", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: CLAUDE, verdict: "pass" }).admitted,
    ).toBe(true);
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: CLAUDE, verdict: undefined }).admitted,
    ).toBe(true);
  });

  it("admits Claude Code connected through the ACP registry (D14 override)", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: ACP, verdict: undefined }).admitted,
    ).toBe(true);
  });

  it("admits other CLI drivers without a probe", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: CODEX, verdict: undefined }).admitted,
    ).toBe(true);
  });

  it("requires an explicit C11 pass from N9 Harness models", () => {
    const base = { workflowsEnabled: true, driver: T4_HARNESS } as const;
    expect(dynamicWorkflowGate({ ...base, verdict: "pass" }).admitted).toBe(true);
    expect(dynamicWorkflowGate({ ...base, verdict: "fail" }).admitted).toBe(false);
    expect(dynamicWorkflowGate({ ...base, verdict: undefined }).admitted).toBe(false);
  });

  it("refuses an unknown driver", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: undefined, verdict: "pass" }).admitted,
    ).toBe(false);
  });

  // 全称规约：任意开关、驱动与结论组合下，只有“开关开 + 驱动已知 + 非 Harness 或 C11 pass”才准入；
  // Claude 与 ACP Claude 绝不特殊拒绝（D14 覆写），否则 appContext 与 /mcp 会各判各的（P77）。
  it("matches the one admission rule for every driver, verdict and switch", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom(...DRIVERS),
        fc.constantFrom(...VERDICTS),
        (workflowsEnabled, [, driver], verdict) => {
          const gate = dynamicWorkflowGate({ workflowsEnabled, driver, verdict });
          expect(gate.admitted).toBe(expectedAdmission(workflowsEnabled, driver, verdict));
          // 拒绝时一定有一句给人看的原因。
          if (!gate.admitted) expect(gate.reason.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 120, seed: 0x5f3a_19c7 },
    );
  });
});

/**
 * 内置默认实例（Claude/Codex/Pi…）通常不写进 settings.providerInstances；准入必须按默认实例
 * 规则把它们补出来，同时不能凭空造出没有默认实例的驱动（t4、acpRegistry）或未知实例。
 */
describe("dynamic workflow provider instance resolution", () => {
  const settings = { ...DEFAULT_SERVER_SETTINGS, providerInstances: {} };
  const defaultDrivers = new Set(
    BUILT_IN_DRIVERS.filter((driver) => driver.metadata.hasDefaultInstance !== false).map(
      (driver) => driver.driverKind as string,
    ),
  );
  const noDefaultDrivers = BUILT_IN_DRIVERS.filter(
    (driver) => driver.metadata.hasDefaultInstance === false,
  ).map((driver) => driver.driverKind as string);
  const allDriverIds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind as string);
  const admitted = (instanceId: string) =>
    dynamicWorkflowGate({
      workflowsEnabled: true,
      driver: dynamicWorkflowInstanceConfig(settings, ProviderInstanceId.make(instanceId))?.driver,
      verdict: undefined,
    }).admitted;

  it("resolves the built-in defaults without a stored entry and refuses unknown ids", () => {
    expect(settings.providerInstances).toEqual({});
    for (const instanceId of ["claudeAgent", "codex", "pi"]) {
      const instance = dynamicWorkflowInstanceConfig(settings, ProviderInstanceId.make(instanceId));
      expect(instance?.driver).toBe(instanceId);
      expect(admitted(instanceId)).toBe(true);
    }
    for (const instanceId of ["unknown-instance", ...noDefaultDrivers]) {
      expect(dynamicWorkflowInstanceConfig(settings, ProviderInstanceId.make(instanceId))).toBe(
        undefined,
      );
      expect(admitted(instanceId)).toBe(false);
    }
  });

  // 全称规约：空 settings 下准入当且仅当实例 id 是本构建里有默认实例的驱动。
  it("admits exactly the built-in drivers that have a default instance", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...allDriverIds, "unknown-instance"),
          fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,20}$/u),
        ),
        (instanceId) => {
          const instance = dynamicWorkflowInstanceConfig(
            settings,
            ProviderInstanceId.make(instanceId),
          );
          if (defaultDrivers.has(instanceId)) {
            expect(instance?.driver).toBe(instanceId);
            expect(admitted(instanceId)).toBe(true);
            return;
          }
          expect(instance).toBeUndefined();
          expect(admitted(instanceId)).toBe(false);
        },
      ),
      { numRuns: 120, seed: 0x3f92_b1d7 },
    );
  });

  it("keeps a stored entry, such as a disabled or customized instance, in charge", () => {
    const stored = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: false,
      config: { binaryPath: "/opt/claude" },
    };
    const withEntry = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [ProviderInstanceId.make("claudeAgent")]: stored },
    };
    expect(
      dynamicWorkflowInstanceConfig(withEntry, ProviderInstanceId.make("claudeAgent")),
    ).toEqual(stored);
    // A disabled entry still resolves: the gate decides, not the lookup.
    expect(
      dynamicWorkflowGate({
        workflowsEnabled: true,
        driver: dynamicWorkflowInstanceConfig(withEntry, ProviderInstanceId.make("claudeAgent"))
          ?.driver,
        verdict: undefined,
      }).admitted,
    ).toBe(true);
  });
});

/** 缓存键用的实例配置摘要：必须是全函数的、与键顺序无关、每个字段变化都能区分。 */
describe("dynamic workflow instance config digest", () => {
  const scalar = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null));
  const configArbitrary = fc.dictionary(fc.string({ minLength: 1 }), scalar, { maxKeys: 4 });

  it("ignores key order and keeps every config value distinct", () => {
    fc.assert(
      fc.property(configArbitrary, configArbitrary, (left, right) => {
        const asEntries = (value: Record<string, unknown>) => Object.entries(value);
        const reversed = Object.fromEntries(asEntries(left).toReversed());
        expect(dynamicWorkflowInstanceConfigDigest(reversed)).toBe(
          dynamicWorkflowInstanceConfigDigest(left),
        );
        const keysEqual =
          Object.keys(left).length === Object.keys(right).length &&
          Object.keys(left).every((key) => key in right);
        const valuesEqual = Object.keys(left).every(
          (key) =>
            dynamicWorkflowInstanceConfigDigest(left[key]) ===
            dynamicWorkflowInstanceConfigDigest(right[key]),
        );
        if (!keysEqual || !valuesEqual) {
          expect(dynamicWorkflowInstanceConfigDigest(left)).not.toBe(
            dynamicWorkflowInstanceConfigDigest(right),
          );
        }
      }),
      { numRuns: 120, seed: 0x2b7c_4d15 },
    );
  });

  it("changes when one nested value changes", () => {
    fc.assert(
      fc.property(configArbitrary, fc.string(), fc.string(), (config, before, after) => {
        fc.pre(before !== after);
        const nested = (value: string) => ({ ...config, harness: { model: value } });
        expect(dynamicWorkflowInstanceConfigDigest(nested(before))).not.toBe(
          dynamicWorkflowInstanceConfigDigest(nested(after)),
        );
      }),
      { numRuns: 80, seed: 0x6a1e_83f2 },
    );
  });
});

/** 共用准入 Effect：/mcp 的可见性与每轮许可提醒必须拿到同一个结论。 */
describe("dynamicWorkflowThreadAdmission", () => {
  const instanceId = ProviderInstanceId.make("t4-instance");

  effectIt.effect("reads the cached C11 verdict and follows the gate for every driver", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "c11-thread-" });
      const scratchInstanceId = ProviderInstanceId.make("t4-instance");
      const config = { baseUrl: "https://api.deepseek.com/v1", customModels: ["deepseek-flash"] };
      const endpoint = dynamicWorkflowEndpointIdentityFromConfig({
        config,
        model: "deepseek-flash",
      });
      expect(endpoint).toBeDefined();
      const filePath = yield* dynamicWorkflowAdmissionCachePath({
        providerStatusCacheDir: cacheDirectory,
        instanceId: scratchInstanceId,
      });
      const verdicts = ["pass", "fail", undefined] as const;
      const cases = fc.sample(
        fc.record({
          workflowsEnabled: fc.boolean(),
          driver: fc.constantFrom(...DRIVERS),
          verdict: fc.constantFrom(...verdicts),
        }),
        { numRuns: 60, seed: 0x17d3_9a44 },
      );
      let written: "pass" | "fail" | undefined;
      for (const { workflowsEnabled, driver, verdict } of cases) {
        if (verdict !== written) {
          if (verdict !== undefined) {
            yield* writeDynamicWorkflowAdmission({
              filePath,
              instanceId: scratchInstanceId,
              model: "deepseek-flash",
              entry: {
                endpoint: endpoint ?? "",
                verdict,
                reason: verdict === "pass" ? "" : "script failed",
                checkedAt: "2026-12-13T00:00:00.000Z",
              },
            });
          }
          written = verdict;
        }
        const gate = yield* dynamicWorkflowThreadAdmission({
          workflowsEnabled,
          driver: driver[1],
          config,
          model: "t4-harness/deepseek-flash",
          instanceId: scratchInstanceId,
          providerStatusCacheDir: cacheDirectory,
        });
        expect(gate.admitted).toBe(expectedAdmission(workflowsEnabled, driver[1], written));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("treats a missing cache directory as no C11 verdict", () =>
    Effect.gen(function* () {
      const gate = yield* dynamicWorkflowThreadAdmission({
        workflowsEnabled: true,
        driver: T4_HARNESS,
        config: { baseUrl: "https://api.deepseek.com/v1" },
        model: "t4-harness/deepseek-flash",
        instanceId,
        providerStatusCacheDir: undefined,
      });
      expect(gate.admitted).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("N9 Harness endpoint identity", () => {
  /** 驱动快照、准入写方与 MCP 门禁读同一个构造器：尾部的 `/v1` 与 `/` 不能各算一个键。 */
  it("collapses Anthropic /v1 and trailing slashes into one key", () => {
    const cases = fc.sample(
      fc.tuple(
        fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/u),
        fc.array(fc.stringMatching(/^[a-z]{2,8}$/u), { maxLength: 2 }),
        fc.constantFrom("", "/v1", "/v1/", "/v1///"),
      ),
      { numRuns: 40, seed: 0x2b93_71ec },
    );
    for (const [host, segments, suffix] of cases) {
      const path = segments.map((segment) => `/${segment}`).join("");
      const bare = `https://${host}.example.com${path}`;
      const identity = t4HarnessEndpointIdentity({
        baseUrl: `${bare}${suffix}`,
        protocol: "anthropic",
        model: "deepseek-flash",
      });
      // 同一端点的多种写法共用一个缓存键。
      expect(identity).toBe(
        t4HarnessEndpointIdentity({
          baseUrl: bare,
          protocol: "anthropic",
          model: "deepseek-flash",
        }),
      );
      expect(identity).toContain(`${host}.example.com`);
      expect(identity).not.toContain("/v1 ");
    }
  });

  it("keeps /v1 for non-Anthropic protocols but still drops trailing slashes", () => {
    const withV1 = t4HarnessEndpointIdentity({
      baseUrl: "https://api.deepseek.com/v1",
      protocol: "openai-chat",
      model: "deepseek-flash",
    });
    const without = t4HarnessEndpointIdentity({
      baseUrl: "https://api.deepseek.com",
      protocol: "openai-chat",
      model: "deepseek-flash",
    });
    expect(withV1).toContain("https://api.deepseek.com/v1");
    expect(withV1).not.toBe(without);
    // 非 Anthropic 协议不剥 /v1，但尾部 `/` 不影响缓存键。
    expect(
      t4HarnessEndpointIdentity({
        baseUrl: "https://api.deepseek.com/v1/",
        protocol: "openai-chat",
        model: "deepseek-flash",
      }),
    ).toBe(withV1);
    expect(
      t4HarnessEndpointIdentity({
        baseUrl: "https://api.deepseek.com/v1///",
        protocol: "openai-chat",
        model: "deepseek-flash",
      }),
    ).toBe(withV1);
  });
});

const instanceId = ProviderInstanceId.make("t4-instance");
const endpoint = t4HarnessEndpointIdentity({
  baseUrl: "https://api.deepseek.com/v1?key=secret#fragment",
  protocol: "openai-chat",
  model: "deepseek-flash",
});

effectIt.effect("keeps C11 verdicts per instance, endpoint and model", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "c11-admission-" });
    const filePath = yield* dynamicWorkflowAdmissionCachePath({
      providerStatusCacheDir: directory,
      instanceId,
    });
    expect(filePath.startsWith(directory)).toBe(true);
    expect(endpoint).not.toContain("secret");

    yield* writeDynamicWorkflowAdmission({
      filePath,
      instanceId,
      model: "deepseek-flash",
      entry: {
        endpoint,
        verdict: "fail",
        reason: "syntax",
        checkedAt: "2026-12-13T00:00:00.000Z",
      },
    });

    const stored = yield* readDynamicWorkflowAdmission({
      filePath,
      instanceId,
      endpoint,
      model: "deepseek-flash",
    });
    expect(stored?.verdict).toBe("fail");

    expect(
      yield* readDynamicWorkflowAdmission({
        filePath,
        instanceId,
        endpoint: "openai-chat https://other.example.com/v1 gpt-6",
        model: "deepseek-flash",
      }),
    ).toBeUndefined();
    expect(
      yield* readDynamicWorkflowAdmission({ filePath, instanceId, endpoint, model: "other" }),
    ).toBeUndefined();
    expect(
      yield* readDynamicWorkflowAdmission({
        filePath,
        instanceId: ProviderInstanceId.make("other-instance"),
        endpoint,
        model: "deepseek-flash",
      }),
    ).toBeUndefined();

    // A second model is merged, not replacing the first.
    yield* writeDynamicWorkflowAdmission({
      filePath,
      instanceId,
      model: "deepseek-v4-pro",
      entry: { endpoint, verdict: "pass", reason: "", checkedAt: "2026-12-13T00:00:01.000Z" },
    });
    const merged = yield* readDynamicWorkflowAdmission({
      filePath,
      instanceId,
      endpoint,
      model: "deepseek-flash",
    });
    expect(merged?.verdict).toBe("fail");
    const second = yield* readDynamicWorkflowAdmission({
      filePath,
      instanceId,
      endpoint,
      model: "deepseek-v4-pro",
    });
    expect(second?.verdict).toBe("pass");
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** 只会写语法错误脚本的假模型；用于 P76-3 的“得不到工具”。 */
const syntaxErrorModel = (): string => 'export const meta = { name: "audit", description: "audit";';

/** 写得出可运行脚本的对照模型。 */
const workingModel = (): string => `export const meta = {
  name: "route-audit",
  description: "Audit route handlers",
};

const rows = await pipeline(args.handlers, (handler) =>
  agent("Audit " + handler, {
    label: handler,
    phase: "Read",
    schema: {
      type: "object",
      properties: {
        handler: { type: "string" },
        risk: { type: "string", enum: ["low", "high"] },
      },
      required: ["handler", "risk"],
      additionalProperties: false,
    },
  }),
);

return rows.map((row) => row.handler + ": " + row.risk).join("\\n");`;

/** 替身代理：从提示词里取出 handler，按 schema 回一个合格对象。 */
const standInAgents: AgentPort = {
  agent: (request) =>
    Promise.resolve({
      status: "ok",
      value: {
        handler: request.prompt.replace(/^Audit\s+/u, "").trim(),
        risk: "high",
      },
    }),
};

const observe = async (script: string): Promise<C11Observation> => {
  let preflightOk = false;
  let preflightReason: string | undefined;
  let agentCallCount = 0;
  try {
    preflight(script);
    preflightOk = true;
    agentCallCount = (script.match(/\bagent\(/gu) ?? []).length;
  } catch (error) {
    preflightReason = error instanceof Error ? error.message : String(error);
  }
  const result = preflightOk
    ? await runWorkflow({
        script,
        args: { handlers: ["getUser", "deleteUser"] },
        agentPort: standInAgents,
      })
    : undefined;
  const value = result?.value;
  const resultStructureOk =
    typeof value === "string" &&
    value.includes("getUser: high") &&
    value.includes("deleteUser: high");
  return {
    preflightOk,
    preflightReason,
    agentCallCount,
    completed: result?.status === "completed",
    resultStructureOk,
  };
};

describe("C11 fake model", () => {
  it("denies the tool to a model that only writes syntax errors", async () => {
    const observation = await observe(syntaxErrorModel());
    expect(observation.preflightOk).toBe(false);
    const check = evaluateC11(observation);
    expect(check.verdict).toBe("fail");
    expect(admitDynamicWorkflow("fail").admitted).toBe(false);
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: T4_HARNESS, verdict: "fail" }).admitted,
    ).toBe(false);
  });

  it("admits a model whose script preflights, runs under stand-in agents, and returns the shape", async () => {
    const observation = await observe(workingModel());
    expect(observation).toMatchObject({
      preflightOk: true,
      completed: true,
      resultStructureOk: true,
    });
    expect(observation.agentCallCount).toBeGreaterThan(0);
    expect(evaluateC11(observation).verdict).toBe("pass");
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: T4_HARNESS, verdict: "pass" }).admitted,
    ).toBe(true);
  });
});
