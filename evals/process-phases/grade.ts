// 职责：process-phases 评测的纯评分器：把模型回复与用例检查逐条对照，输出问题列表。
// 边界：不联网、不读文件；run.ts 负责调用模型，run.test.ts 负责在 CI 里测本文件。
// 核心不变量：同一回复与检查得到同一问题列表；对照用例只能因为「多做了事」而失败。

export interface PhaseCheck {
  readonly kind: "requires" | "forbids";
  readonly pattern: RegExp;
  readonly problem: string;
}

export function gradePhaseReply(
  reply: string,
  checks: ReadonlyArray<PhaseCheck>,
): ReadonlyArray<string> {
  const text = reply.trim();
  const problems: Array<string> = [];
  for (const check of checks) {
    const matched = check.pattern.test(text);
    if (check.kind === "requires" && !matched) problems.push(check.problem);
    if (check.kind === "forbids" && matched) problems.push(check.problem);
  }
  return problems;
}
