// 职责：7 个内置流程 playbook 的阶段指令与内联原则原文，以及供模型可见面快照汇总的文本。
// 边界：只放给模型看的文本；不写密钥、机器路径与运行时数据；原则原文取自 pstack vendor。
// 核心不变量：报告阶段只能引用这里已内联的原则 id；文本变化必须走快照对比与 process-phases 评测。

/** pstack 叶子原则原文（去掉 frontmatter）。阶段指令引用哪个 id，就必须在这里内联全文。 */
const PRINCIPLES: Readonly<Record<string, string>> = {
  "principle-attack-the-premise": `# Attack the Premise

When two or more fixes that share one premise have failed the same gate, suspect the premise, not the fixes.

- Write the premise down: the one sentence every failed fix assumed.
- Test it before the next fix. Find an observation that would come out differently if the premise were false, and make it. Look at how the failures are distributed, not only at how large they are.
- If the evidence contradicts the premise, look for what the failures share that it did not predict. If one part always lands on the losing side, change what puts it there instead of adding a mechanism that cleans up after it.

Do not start the next fix before the premise is written down and tested.`,
  "principle-fix-root-causes": `# Fix Root Causes

Fix the fault, not the place where it surfaced. The root cause is the first place the system did something it should not do, or failed to handle a state it should handle.

- Reproduce first. Ask "why" until the answer is a wrong decision in the code. When stuck, instrument and read the actual state.
- Ask whether the state that triggered the symptom is legitimate. If it is, handle it where the code broke. If it should never exist, a check there hides the bug, so find what produced it. Guards, retries, swallowed errors, clamped values, and discarded state are the usual ways to hide a bug.
- Fix the pattern, not the instance. Find every place with the same fault.
- If the deciding fact took a deep dig, propose the cheap, always-on signal that would have shown it at first look.`,
  "principle-prove-it-works": `# Prove It Works

Verify every output by checking the real thing directly: run the feature, read the actual value, inspect the diff. Proxies (file mtimes, self-reports, cached output, "it compiles") do not count. When a check fails, suspect the observation method before the system.

Script the check when you can. A deterministic script that reruns the comparison beats a one-time look. Keep its output where the human can see it, and commit it only when the trail must be auditable later.`,
  "principle-subtract-before-you-add": `# Subtract Before You Add

When evolving a system, remove complexity first, then build. Default to subtraction.

Make simplification a continual investment. Leave the design slightly simpler and more capable behind the same or smaller surface than you found it.

- Sequence removal before construction
- Cut before you polish (get to the minimum before investing in quality)
- Design for observed usage, not speculative edge cases
- No speculative validators, parsers, or guards beyond what the spec demands
- Simplify prompts (remove redundant instructions, excessive templates)
- When a reference has no novel content, delete it rather than leaving a stub`,
  "principle-minimize-reader-load": `# Minimize Reader Load

Reader load is the work a reader must do to understand code. It has two independent axes: layers to trace between the question and the answer, and hidden or mutable state to hold in their head. Guard both.

- Collapse layers that only forward: wrappers with one caller, adapters with no second implementation, pass-through methods. Inline them.
- Shrink state scope: returns over mutations, locals over fields, fields over module state, module state over globals. Derive instead of sync.
- Name an invariant once at the boundary, not in every consumer.

The test: can a new reader answer "where does X come from?" and "what can change X?" in under 30 seconds? If not, cut layers or cut state.`,
  "principle-explain-the-number": `# Explain the Number

- **Write the decision before you run.** Name the result that would change it, and the noise floor. Stop when the run-to-run spread is larger than the effect.
- **Ask "why not double?"** Name the resource or code path that bounds the result, from a profile or counters taken during a run. A guess from reading the code is not a limiter.
- **List what else the number could be measuring** (errors, skipped or cached work, code that never ran, an untuned side, noise, a piece too small to matter) and rule out each one with evidence.
- **Keep the run count, the spread, and the limiter with the number.**

For a performance number, run the benchmark-checklist skill. For an eval result, ask whether every run did the task, whether the gap holds across trials and models, and whether the scenario matters.`,
  "principle-outcome-oriented-execution": `# Outcome-Oriented Execution

Optimize for the intended, verifiable end state rather than preserving smooth intermediate states.

**Why:** Keeping every intermediate step fully stable often creates temporary compatibility code that becomes long-lived debt. Converge on the target architecture and prove correctness at explicit verification boundaries.

**Core rule:**
- Prioritize end-state integrity over transitional stability
- Intermediate breakage is acceptable when it is planned, scoped, and reversible

**Guardrails:**
- Use this for planned rewrites and migrations with explicit phase boundaries
- Declare where temporary breakage is acceptable
- Keep high-signal checks for actively touched areas while migrating
- Require full static and runtime verification at plan completion`,
  "principle-sequence-verifiable-units": `# Sequence work into verifiable units

Order work as small units that each end in a state you can check, and do not advance until the current one is green.

In a sweep, migration, or run of similar edits, each unit is a bracket: known-good state, one change, run the check, proceed. Run the per-unit check even when a tool does the edits.

Deliver in the order that proves the work: the failing test first, then the fix. The subtraction before the reshape. The baseline before the treatment. Each commit lands on its own.`,
};

/** 阶段指令引用原则时必须使用这些 id；报告阶段的 lint 门禁只允许这个集合。 */
export const INLINED_PRINCIPLE_IDS: ReadonlyArray<string> = Object.keys(PRINCIPLES);

const inlined = (id: string): string => {
  const text = PRINCIPLES[id];
  if (text === undefined) throw new Error(`No inlined principle for ${id}.`);
  return text;
};

/** 渲染阶段指令：任务文本 + 本阶段用到的原则原文。 */
const phaseBrief = (text: string, principles: ReadonlyArray<string> = []): string =>
  [
    text.trim(),
    "",
    "Principles for this phase (quote their ids only if you use them):",
    ...principles.map((id) => `\n--- ${id} ---\n${inlined(id)}`),
  ].join("\n");

export const INVESTIGATE_BRIEF = phaseBrief(
  `Investigate the task before proposing anything. Reproduce what you can, trace the mechanism to the first place the system went wrong, and list what you ruled out.
Return a conclusion with file or path:line evidence, or a recommendation with a trade-off table. A conclusion without a reference is not a conclusion.`,
  ["principle-attack-the-premise", "principle-fix-root-causes"],
);

export const INVESTIGATION_REPORT_BRIEF = phaseBrief(
  `Write the investigation report. State the finding, the evidence that supports it, what you ruled out, and what you recommend next. Name the principles you applied by their ids.`,
  ["principle-attack-the-premise", "principle-fix-root-causes"],
);

export const BUG_REPRODUCE_BRIEF = phaseBrief(
  `Reproduce the bug on the surface it happens on. Return the exact command you ran in a command named "reproduce", with its real exit code and output. Do not fix anything yet; a reproduction that passes is not a reproduction.`,
  ["principle-prove-it-works"],
);

export const BUG_LOCATE_BRIEF = phaseBrief(
  `Locate the mechanism. The root cause is the first place the system did something it should not do. Cite path:line references and say what state made it happen. Do not change code in this phase.`,
  ["principle-fix-root-causes"],
);

export const BUG_FIX_BRIEF = phaseBrief(
  `Fix the root cause, not the symptom. Keep the change minimal, then re-run the reproduction under a command named "fix" and report the commit. Run the project's approved test script as well.`,
  ["principle-fix-root-causes", "principle-sequence-verifiable-units"],
);

/** 修复验证与复现绑定：门禁只接受与复现相同的那条命令。 */
export const SAME_COMMAND_BRIEF = (source: string, field: string, command: string): string =>
  `The command that reproduced this bug is the one named "${source}": \`${command}\`. Submit that exact command again as "${field}"; the gate compares the two and rejects a different command.`;

export const BUG_ADVERSARIAL_BRIEF = phaseBrief(
  `Try to break the fix: adjacent callers, the state that produced the bug, and the assertions that would have caught it. Report what you tried and what survived.`,
  ["principle-attack-the-premise", "principle-prove-it-works"],
);

export const BUG_REPORT_BRIEF = phaseBrief(
  `Write the bug report. Include: what was broken, the root cause, the fix, how it was verified, and the failing-then-passing output verbatim. Cite only principles you actually applied.`,
  ["principle-fix-root-causes", "principle-prove-it-works"],
);

export const FEATURE_DESIGN_BRIEF = phaseBrief(
  `Design before implementing. Describe the data shape, two candidate shapes, and the trade-offs between them. Prefer the smaller surface.`,
  ["principle-subtract-before-you-add"],
);

export const FEATURE_THROUGHPUT_BRIEF = phaseBrief(
  `Fill the four throughput checkpoints: the hot path, the budget or target, how it will be measured, and the fallback when the target is missed. Each field is required; write "n/a: <reason>" when one truly does not apply.`,
  ["principle-explain-the-number"],
);

export const FEATURE_IMPLEMENT_BRIEF = phaseBrief(
  `Implement the design in verifiable units. Report the commit and run the approved test script. Do not widen the scope beyond the design.`,
  ["principle-sequence-verifiable-units", "principle-subtract-before-you-add"],
);

export const FEATURE_VERIFY_BRIEF = phaseBrief(
  `Verify the feature on every surface it touches. Report the surfaces, the scenarios you ran, and what you observed. Run the approved test script.`,
  ["principle-prove-it-works"],
);

export const FEATURE_REPORT_BRIEF = phaseBrief(
  `Write the feature report: the design chosen, what shipped, the surfaces verified, and the evidence. Cite only principles you actually applied.`,
  ["principle-prove-it-works", "principle-subtract-before-you-add"],
);

export const REFACTOR_PIN_BRIEF = phaseBrief(
  `Pin the current behavior first. Return a command named "pin" whose output captures the behavior, with its real exit code. Do not edit code in this phase.`,
  ["principle-prove-it-works"],
);

export const REFACTOR_TARGET_BRIEF = phaseBrief(
  `Describe the target shape and why it lowers reader load: which layers collapse, which state shrinks, and what stays the same.`,
  ["principle-minimize-reader-load", "principle-subtract-before-you-add"],
);

export const REFACTOR_MIGRATE_BRIEF = phaseBrief(
  `Migrate in verifiable units. After each unit the pin command must still pass. Report the commit and run the approved test script.`,
  ["principle-sequence-verifiable-units", "principle-minimize-reader-load"],
);

export const REFACTOR_VALUE_BRIEF = phaseBrief(
  `Explain the reader-load change to a person: what a new reader can now answer faster, and what they must still trace. This gate is answered by a person.`,
  ["principle-minimize-reader-load"],
);

export const REFACTOR_REPORT_BRIEF = phaseBrief(
  `Write the refactoring report: the pinned behavior, the target shape, the migration units, and the reader-load change. Cite only principles you actually applied.`,
  ["principle-minimize-reader-load", "principle-subtract-before-you-add"],
);

export const PERF_BASELINE_BRIEF = phaseBrief(
  `Measure the baseline before changing anything. Report the metric, the probe command named "probe", the values, the run count, and the spread. A single run is not a baseline.`,
  ["principle-explain-the-number"],
);

export const PERF_FIX_BRIEF = phaseBrief(
  `Fix the limiter the baseline identified, not a guessed one. Report the mechanism and the commit, and run the approved test script.`,
  ["principle-explain-the-number"],
);

export const PERF_REMEASURE_BRIEF = phaseBrief(
  `Re-measure with the same probe, run count, and spread. Report the new values. If the difference is inside the noise floor, say so and treat the result as INCONCLUSIVE.`,
  ["principle-explain-the-number", "principle-prove-it-works"],
);

export const PERF_REPORT_BRIEF = phaseBrief(
  `Write the performance report: the metric, baseline, the limiter, the change, the re-measured values, the spread, and the noise floor. Cite only principles you actually applied.`,
  ["principle-explain-the-number"],
);

export const PROTOTYPE_FRAME_BRIEF = phaseBrief(
  `Name the decision this prototype will settle. If there is no decision, stop and say the work should be a feature instead.`,
  ["principle-subtract-before-you-add"],
);

export const PROTOTYPE_BUILD_BRIEF = phaseBrief(
  `Build the smallest prototype that settles the decision, in a throwaway path outside production source. Report the path, the variants, and what each variant shows.`,
  ["principle-prove-it-works"],
);

export const PROTOTYPE_SUGGEST_BRIEF = phaseBrief(
  `Recommend one variant to a person, with the evidence and what would change your mind. This gate is answered by a person.`,
  ["principle-attack-the-premise"],
);

export const FIGURE_FRAME_BRIEF = phaseBrief(
  `Frame the work: a falsifiable completion predicate, the scope, and the strictness of verification. A person answers this gate before any implementation.`,
  ["principle-outcome-oriented-execution"],
);

export const FIGURE_DESIGN_BRIEF = phaseBrief(
  `Design the phase list: each phase has a hypothesis, a change, a measurement, and a keep-or-revert decision. A person answers this gate.`,
  ["principle-sequence-verifiable-units"],
);

export const FIGURE_LOOP_BRIEF = phaseBrief(
  `Run one loop unit: state the hypothesis, record the baseline values and noise floor, make the change, then re-measure with the same command. Report both measurements with their values, run counts, spreads, and noise floors. Do not advance on a difference inside the noise floor, whatever decision you submit.`,
  ["principle-explain-the-number", "principle-prove-it-works"],
);

export const FIGURE_HANDOFF_BRIEF = phaseBrief(
  `Hand the work back: what was learned, what was kept, what was reverted, and what a person should do next. Cite only principles you actually applied.`,
  ["principle-outcome-oriented-execution", "principle-explain-the-number"],
);

/** 交给模型可见面快照的汇总文本；新增阶段指令必须出现在这里。 */
export const PROCESS_MODEL_VISIBLE_TEXT = [
  INVESTIGATE_BRIEF,
  INVESTIGATION_REPORT_BRIEF,
  BUG_REPRODUCE_BRIEF,
  BUG_LOCATE_BRIEF,
  BUG_FIX_BRIEF,
  SAME_COMMAND_BRIEF("reproduce", "fix", "pnpm test"),
  BUG_ADVERSARIAL_BRIEF,
  BUG_REPORT_BRIEF,
  FEATURE_DESIGN_BRIEF,
  FEATURE_THROUGHPUT_BRIEF,
  FEATURE_IMPLEMENT_BRIEF,
  FEATURE_VERIFY_BRIEF,
  FEATURE_REPORT_BRIEF,
  REFACTOR_PIN_BRIEF,
  REFACTOR_TARGET_BRIEF,
  REFACTOR_MIGRATE_BRIEF,
  REFACTOR_VALUE_BRIEF,
  REFACTOR_REPORT_BRIEF,
  PERF_BASELINE_BRIEF,
  PERF_FIX_BRIEF,
  PERF_REMEASURE_BRIEF,
  PERF_REPORT_BRIEF,
  PROTOTYPE_FRAME_BRIEF,
  PROTOTYPE_BUILD_BRIEF,
  PROTOTYPE_SUGGEST_BRIEF,
  FIGURE_FRAME_BRIEF,
  FIGURE_DESIGN_BRIEF,
  FIGURE_LOOP_BRIEF,
  FIGURE_HANDOFF_BRIEF,
].join("\n---\n");
