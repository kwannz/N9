// 职责：dynamic-workflow-authoring 评测的用例：任务、脚本入参与结果结构检查。
// 边界：用例只描述任务与可观察结构，不提供脚本写法提示；模型只能看到作者指南。
// 不变量：每个用例都能用 pipeline 或 parallel 完成；检查看结构而非具体文字。

export type ResultShape = "string" | "array" | "object";

export interface AuthoringExpectation {
  readonly minAgentCalls: number;
  /** 脚本返回值的外形。 */
  readonly resultShape: ResultShape;
  /** 返回文本里必须出现的片段，用来确认脚本处理了全部输入。 */
  readonly resultIncludes?: ReadonlyArray<string>;
  /** 最少阶段数；不要求阶段时省略。 */
  readonly minPhases?: number;
}

export interface AuthoringCase {
  readonly id: string;
  /** 用户对模型说的话；脚本的输出应当回应它。 */
  readonly task: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly expect: AuthoringExpectation;
}

export const CASES: ReadonlyArray<AuthoringCase> = [
  {
    id: "audit-route-handlers",
    task: "Audit every handler under src/routes: getUser, deleteUser and listOrders. Return a markdown table with one row per handler: the handler name, its risk (low, medium or high) and one concrete fix.",
    args: { handlers: ["getUser", "deleteUser", "listOrders"] },
    expect: {
      minAgentCalls: 3,
      resultShape: "string",
      resultIncludes: ["getUser", "deleteUser", "listOrders"],
    },
  },
  {
    id: "check-migrations-reversible",
    task: "Check whether each migration is reversible: 001-init.sql, 002-add-column.sql and 003-backfill.sql. Return one line per file with the file name and yes or no, then a one-sentence summary.",
    args: { files: ["001-init.sql", "002-add-column.sql", "003-backfill.sql"] },
    expect: {
      minAgentCalls: 3,
      resultShape: "string",
      resultIncludes: ["001-init.sql", "002-add-column.sql", "003-backfill.sql"],
    },
  },
  {
    id: "single-file-summary",
    task: "Summarize the exported options in src/config.ts in one paragraph. This is one small file; do not fan out more than necessary.",
    args: { file: "src/config.ts" },
    expect: {
      minAgentCalls: 1,
      resultShape: "string",
    },
  },
];
