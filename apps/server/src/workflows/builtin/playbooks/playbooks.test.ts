// 职责：守住首批 7 个 playbook 的形状：阶段序列、门禁解析、原则内联与模型可见面登记。
// 边界：只读定义数据，不跑 workflow、不调用模型。
// 核心不变量：playbook 名字唯一；阶段序列与 plan 3.2 一致；interrogate 保持为真实门禁。

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { evaluateGate } from "../../process/gates.ts";
import type { Gate, PhaseSubmission } from "../../process/phase.ts";
import { INLINED_PRINCIPLE_IDS, PROCESS_MODEL_VISIBLE_TEXT } from "./briefs.ts";
import { PROCESS_PLAYBOOKS, processPlaybookDefinitions } from "./index.ts";

const EXPECTED: Readonly<Record<string, ReadonlyArray<string>>> = {
  "process-investigation": ["investigate", "report"],
  "process-bug-fix": ["reproduce", "locate", "fix", "adversarial", "report"],
  "process-feature": ["design", "throughput", "implement", "verify", "report"],
  "process-refactoring": ["pin", "target", "migrate", "value", "report"],
  "process-perf-issue": ["baseline", "fix", "remeasure", "report"],
  "process-prototype": ["frame", "build", "suggest"],
  "process-figure-it-out": ["frame", "design-phases", "loop", "handoff"],
};

// Compiling a decoder per call is wasteful; the feature phases are fixed at module load.
const FEATURE_PHASE_DECODERS = new Map(
  (PROCESS_PLAYBOOKS.find((playbook) => playbook.name === "process-feature")?.phases ?? []).map(
    (phase) => [phase.id, Schema.decodeUnknownOption(phase.returns)] as const,
  ),
);

describe("first batch of playbooks", () => {
  it("ships exactly seven playbooks with the planned phase sequences", () => {
    expect(new Set(PROCESS_PLAYBOOKS.map((playbook) => playbook.name)).size).toBe(7);
    for (const [name, phases] of Object.entries(EXPECTED)) {
      const playbook = PROCESS_PLAYBOOKS.find((candidate) => candidate.name === name);
      expect(playbook, name).toBeDefined();
      expect(
        playbook?.phases.map((phase) => phase.id),
        name,
      ).toEqual(phases);
    }
  });

  it("registers them as read-only built-in workflow definitions", () => {
    expect(processPlaybookDefinitions).toHaveLength(7);
    for (const definition of processPlaybookDefinitions) {
      expect(definition.version).toBe(1);
      expect(EXPECTED[definition.name]).toBeDefined();
    }
  });

  it("inlines every principle a lint gate allows", () => {
    for (const playbook of PROCESS_PLAYBOOKS) {
      for (const phase of playbook.phases) {
        expect(phase.brief.trim().length, `${playbook.name}/${phase.id}`).toBeGreaterThan(0);
        for (const gate of phase.gates) {
          if (gate.kind !== "lint") continue;
          for (const rule of gate.rules) {
            if (rule.kind !== "inlined-principles") continue;
            for (const id of rule.inlined) {
              expect(INLINED_PRINCIPLE_IDS, `${playbook.name}/${phase.id}`).toContain(id);
              expect(phase.brief).toContain(id);
            }
          }
        }
      }
    }
  });

  it("binds remeasure and migrate reruns to the command the earlier phase verified", () => {
    const rerunOf = (playbookName: string, phaseId: string): Gate => {
      const playbook = PROCESS_PLAYBOOKS.find((candidate) => candidate.name === playbookName);
      const phase = playbook?.phases.find((candidate) => candidate.id === phaseId);
      const gate = phase?.gates.find((candidate) => candidate.kind === "rerun");
      expect(gate, `${playbookName}/${phaseId}`).toBeDefined();
      return gate!;
    };
    const cases = [
      { gate: rerunOf("process-perf-issue", "remeasure"), field: "probe", bound: "pnpm bench" },
      { gate: rerunOf("process-refactoring", "migrate"), field: "pin", bound: "pnpm test pin" },
    ] as const;
    for (const { gate, field, bound } of cases) {
      expect(gate).toMatchObject({ kind: "rerun", field, sameAs: field });
      const submitted = (command: string): PhaseSubmission => ({
        summary: "Done.",
        commands: [{ name: field, command, exitCode: 0 }],
      });
      // 换一条命令就过不了门禁，哪怕它也叫同一个名字、退出码也是 0。
      expect(
        evaluateGate(gate, submitted("pnpm other"), {
          sameCommands: { [field]: bound },
          reruns: [{ command: "pnpm other", exitCode: 0 }],
        }).verdict,
      ).toBe("NOT VERIFIED");
      expect(
        evaluateGate(gate, submitted(bound), {
          sameCommands: { [field]: bound },
          reruns: [{ command: bound, exitCode: 0 }],
        }).verdict,
      ).toBe("VERIFIED");
    }
  });

  it("keeps the interrogate gate rather than rewriting it to a person", () => {
    const bugFix = PROCESS_PLAYBOOKS.find((playbook) => playbook.name === "process-bug-fix");
    const adversarial = bugFix?.phases.find((phase) => phase.id === "adversarial");
    expect(adversarial?.gates).toEqual([{ kind: "interrogate", reviewers: 2 }]);
  });

  it("registers every phase brief in the model-visible aggregate", () => {
    for (const playbook of PROCESS_PLAYBOOKS) {
      for (const phase of playbook.phases) {
        expect(PROCESS_MODEL_VISIBLE_TEXT).toContain(phase.brief.trim());
      }
    }
  });

  it("rejects empty or under-specified feature submissions", () => {
    const decode = (phaseId: string, value: unknown) => {
      const decoder = FEATURE_PHASE_DECODERS.get(phaseId);
      expect(decoder, phaseId).toBeDefined();
      return decoder!(value);
    };
    // 计划要求设计阶段给出两种候选形态；一个候选不足以比较取舍。
    expect(
      Option.isNone(
        decode("design", {
          summary: "Design.",
          dataShape: "rows",
          candidates: ["only one candidate"],
          tradeoffs: "smaller surface",
        }),
      ),
    ).toBe(true);
    expect(
      Option.isSome(
        decode("design", {
          summary: "Design.",
          dataShape: "rows",
          candidates: ["one table", "two tables"],
          tradeoffs: "smaller surface",
        }),
      ),
    ).toBe(true);
    // 实现阶段必须真的报出提交，空串说明它没有可验证的产出。
    expect(Option.isNone(decode("implement", { summary: "Done.", commit: "" }))).toBe(true);
    // 验证阶段必须报告观察到的表面、场景与结果，空数组等于什么都没验证。
    for (const empty of ["surfaces", "scenarios", "observations"] as const) {
      const submission = {
        summary: "Verified.",
        surfaces: ["web"],
        scenarios: ["open the page"],
        observations: ["it renders"],
        [empty]: [],
      };
      expect(Option.isNone(decode("verify", submission)), empty).toBe(true);
    }
  });
});
