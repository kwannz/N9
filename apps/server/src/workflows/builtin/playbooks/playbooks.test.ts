// 职责：守住首批 7 个 playbook 的形状：阶段序列、门禁解析、原则内联与模型可见面登记。
// 边界：只读定义数据，不跑 workflow、不调用模型。
// 核心不变量：playbook 名字唯一；阶段序列与 plan 3.2 一致；interrogate 在 P51 前落到人工门禁。

import { describe, expect, it } from "vite-plus/test";

import { resolveGates } from "../../process/gates.ts";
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

  it("shows interrogate as not enabled and falls back to a person", () => {
    const bugFix = PROCESS_PLAYBOOKS.find((playbook) => playbook.name === "process-bug-fix");
    const adversarial = bugFix?.phases.find((phase) => phase.id === "adversarial");
    expect(adversarial?.gates).toEqual([{ kind: "interrogate", reviewers: 2 }]);
    const resolved = resolveGates(adversarial?.gates ?? []);
    expect(resolved[0]?.kind).toBe("human");
  });

  it("registers every phase brief in the model-visible aggregate", () => {
    for (const playbook of PROCESS_PLAYBOOKS) {
      for (const phase of playbook.phases) {
        expect(PROCESS_MODEL_VISIBLE_TEXT).toContain(phase.brief.trim());
      }
    }
  });
});
