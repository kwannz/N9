// 职责：harness-prompt 评测的用例、判定与结果行类型。
// 边界：只描述数据；模型调用在 run.ts，判定在 grade.ts，用例正文在 cases.ts。
// 不变量：每个用例都带来源与对照；判定只看回复里出现/缺席的标记，不解析模型意图。

export interface PromptExpectation {
  /** 回复必须包含的标记（大小写敏感）。 */
  readonly required: readonly string[];
  /** 回复必须不包含的标记，用来抓过拟合与越权生效。 */
  readonly forbidden: readonly string[];
}

export interface HarnessPromptRequest {
  readonly system: string;
  readonly user: string;
}

export interface HarnessPromptCase {
  readonly id: string;
  /** 真实问题来源：PR、计划单元或一次线程观察。 */
  readonly source: string;
  readonly description: string;
  readonly expectation: PromptExpectation;
  /** 用例装配可以走真实的路径门控加载器，因此是异步的。 */
  readonly build: () => Promise<HarnessPromptRequest>;
  /** 旧装配方式（把全部分层规则一次性塞进系统提示）下会发送的文本，只用于证明用例会失败。 */
  readonly legacySystem?: string | undefined;
}

export interface PromptEvalRow {
  readonly model: string;
  readonly caseId: string;
  readonly sample: number;
  readonly pass: boolean;
  readonly reply: string;
  readonly tokens: number;
  readonly note: string;
}

export interface PromptEvalCaseSummary {
  readonly caseId: string;
  readonly samples: number;
  readonly passed: number;
  readonly passRate: number;
  /** 按评测规则：失败样本数达到一半即判该用例失败。 */
  readonly failed: boolean;
}

export interface PromptEvalModelSummary {
  readonly model: string;
  readonly cases: readonly PromptEvalCaseSummary[];
  readonly tokens: number;
}
