// 职责：adversarial-review 评测的用例与结果形状：已知缺陷、干净对照与逐样本评分。
// 边界：只含类型；run.ts 发现用例，grade.ts 负责纯评分。
// 核心不变量：缺陷用例必须给出至少一个可命中的信号；对照用例没有信号，任何可用发现都算误报。

export type CaseKind = "defect" | "control";

export interface AdversarialCase {
  readonly id: string;
  /** 这个用例复现的真实缺陷或对照来自哪里。 */
  readonly source: string;
  readonly kind: CaseKind;
  /** 交给评审者的 unified diff。 */
  readonly diff: string;
  /** 缺陷用例：可用发现的标题/命令/输出/期望中至少命中一个信号。 */
  readonly signals?: ReadonlyArray<string>;
}

export interface UsableFinding {
  readonly title: string;
  readonly command: string;
  readonly output: string;
  readonly expected: string;
}

export interface GradeResult {
  readonly findings: ReadonlyArray<UsableFinding>;
  /** 缺陷用例：至少一条发现命中了已知缺陷信号。 */
  readonly detected: boolean;
  /** 对照用例：至少报告了一条可用发现。 */
  readonly falsePositive: boolean;
  readonly problems: ReadonlyArray<string>;
}

export interface EvalRow {
  readonly model: string;
  /** anthropic / openai / deepseek / other，用于按模型族汇总。 */
  readonly family: string;
  readonly case: string;
  readonly kind: CaseKind;
  readonly sample: number;
  readonly raw: string | undefined;
  readonly findings: number;
  readonly detected: boolean;
  readonly falsePositive: boolean;
  readonly problems: ReadonlyArray<string>;
  readonly tokens: number;
}

export interface FamilyRates {
  readonly family: string;
  readonly samples: number;
  /** 缺陷样本中至少命中一条已知缺陷的比例；该族没有样本时为 null。 */
  readonly detectionRate: number | null;
  /** 对照样本中出现任一可用发现的比例；该族没有对照时为 null。 */
  readonly falsePositiveRate: number | null;
}
