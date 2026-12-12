// 职责：判定 harness-prompt 的单条回复，并按“失败样本达到一半”汇总每个模型每个用例。
// 边界：纯逻辑，不发请求；CI 的 run.test.ts 只测这一层。
// 不变量：空回复一律失败；required 全出现且 forbidden 全不出现才算通过。

import type { PromptEvalModelSummary, PromptEvalRow, PromptExpectation } from "./types.ts";

export interface GradedReply {
  readonly pass: boolean;
  readonly note: string;
}

export function judgeReply(expectation: PromptExpectation, reply: string): GradedReply {
  if (reply.trim().length === 0) return { pass: false, note: "empty reply" };
  const missing = expectation.required.filter((token) => !reply.includes(token));
  const leaked = expectation.forbidden.filter((token) => reply.includes(token));
  if (missing.length > 0) return { pass: false, note: `missing ${missing.join(", ")}` };
  if (leaked.length > 0) return { pass: false, note: `leaked ${leaked.join(", ")}` };
  return { pass: true, note: "ok" };
}

export function summarizeRows(rows: readonly PromptEvalRow[]): readonly PromptEvalModelSummary[] {
  const byModel = new Map<string, Array<PromptEvalRow>>();
  for (const row of rows) {
    const existing = byModel.get(row.model);
    if (existing === undefined) byModel.set(row.model, [row]);
    else existing.push(row);
  }

  const summaries: PromptEvalModelSummary[] = [];
  for (const [model, modelRows] of byModel) {
    const byCase = new Map<string, Array<PromptEvalRow>>();
    for (const row of modelRows) {
      const existing = byCase.get(row.caseId);
      if (existing === undefined) byCase.set(row.caseId, [row]);
      else existing.push(row);
    }
    const cases = [...byCase.entries()].map(([caseId, caseRows]) => {
      const passed = caseRows.filter((row) => row.pass).length;
      const failed = caseRows.length - passed;
      return {
        caseId,
        samples: caseRows.length,
        passed,
        passRate: caseRows.length === 0 ? 0 : passed / caseRows.length,
        // 评测规则：半数或以上样本失败，该用例算失败。
        failed: failed * 2 >= caseRows.length,
      };
    });
    summaries.push({
      model,
      cases,
      tokens: modelRows.reduce((total, row) => total + row.tokens, 0),
    });
  }
  return summaries;
}
