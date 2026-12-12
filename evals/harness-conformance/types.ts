// 职责：harness-conformance 评测的行类型与探针子集。
// 边界：只描述数据；真实模型调用在 run.ts，判定在 grade.ts。
// 不变量：评测只覆盖能在普通 Messages/Responses 请求里观察的工具调用探针。

export const BASELINE_PROBES = ["C1", "C2", "C5"] as const;
export type BaselineProbe = (typeof BASELINE_PROBES)[number];

export interface ToolCallRecord {
  readonly name: string;
  /** 已解析的参数；解析失败时为 undefined。 */
  readonly input: unknown;
}

export interface ConformanceEvalRow {
  readonly model: string;
  readonly probe: BaselineProbe;
  readonly sample: number;
  /** 探针谓词是否通过。 */
  readonly pass: boolean;
  /** 本次响应里观察到的工具调用数。 */
  readonly toolCalls: number;
  readonly tokens: number;
  readonly note: string;
}
