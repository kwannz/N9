// 职责：P76 准入的单元测试：门禁真值表、C11 缓存失效，以及“只会写语法错误脚本的假模型”。
// 边界：假模型只返回脚本文本；预检、运行时与替身代理都是仓库里的真实实现。
// 不变量：C11 缺席或失败都拿不到工具；缓存只在实例、端点与模型都匹配时复用。

import { it as effectIt } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t4tools/contracts";
import {
  admitDynamicWorkflow,
  evaluateC11,
  type C11Observation,
} from "@t4tools/harness-core/conformance/dynamicWorkflow";
import type { AgentPort } from "@t4tools/dynamic-workflow/hooks";
import { runWorkflow } from "@t4tools/dynamic-workflow/runtime";
import { preflight } from "@t4tools/dynamic-workflow/preflight";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { describe, expect, it } from "vite-plus/test";

import {
  dynamicWorkflowAdmissionCachePath,
  dynamicWorkflowEndpointIdentity,
  dynamicWorkflowGate,
  readDynamicWorkflowAdmission,
  writeDynamicWorkflowAdmission,
} from "./admission.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const T4_HARNESS = ProviderDriverKind.make("t4");

describe("dynamic workflow gate", () => {
  it("is closed while Labs is off, whatever the driver", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: false, driver: CODEX, verdict: "pass" }).admitted,
    ).toBe(false);
  });

  it("is closed for Claude-driven threads (D14)", () => {
    const gate = dynamicWorkflowGate({
      workflowsEnabled: true,
      driver: CLAUDE,
      verdict: "pass",
    });
    expect(gate.admitted).toBe(false);
    expect(gate.reason).toContain("Claude Code's native workflows");
  });

  it("is closed for Claude Code connected through the ACP registry (D14)", () => {
    const gate = dynamicWorkflowGate({
      workflowsEnabled: true,
      driver: ProviderDriverKind.make("acpRegistry"),
      verdict: undefined,
      config: { source: "registry", agentId: "claude-acp" },
    });
    expect(gate.admitted).toBe(false);
    const local = dynamicWorkflowGate({
      workflowsEnabled: true,
      driver: ProviderDriverKind.make("acpRegistry"),
      verdict: undefined,
      config: { source: "local", commandPath: "/opt/bin/claude-agent-acp" },
    });
    expect(local.admitted).toBe(false);
  });

  it("admits a non-Claude ACP agent", () => {
    expect(
      dynamicWorkflowGate({
        workflowsEnabled: true,
        driver: ProviderDriverKind.make("acpRegistry"),
        verdict: undefined,
        config: { source: "registry", agentId: "devin" },
      }).admitted,
    ).toBe(true);
  });

  it("admits other CLI drivers without a probe", () => {
    expect(
      dynamicWorkflowGate({ workflowsEnabled: true, driver: CODEX, verdict: undefined }).admitted,
    ).toBe(true);
  });

  it("requires an explicit C11 pass from T4 Harness models", () => {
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
});

const instanceId = ProviderInstanceId.make("t4-instance");
const endpoint = dynamicWorkflowEndpointIdentity({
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
