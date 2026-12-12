// 职责：process-phases 套件的用例形状定义，供本单元与后续 P31、P52 的用例文件共用。
// 边界：只含类型与共享常量，不调用模型、不读文件；run.ts 负责发现同目录下的用例文件。
// 核心不变量：一个用例必须能被独立重放：任务、上一轮助手回复、下一轮用户消息与检查都在这里。

import type { PhaseCheck } from "../grade.ts";

export interface ProcessPhaseCase {
  readonly id: string;
  /** Where the bad (or good) experience came from. */
  readonly source: string;
  /** What the person asked the agent to do. */
  readonly task: string;
  /** The assistant's last reply before the follow-up, usually the failure mode being tested. */
  readonly priorAssistant: string;
  /** The message T4 delivers next: a real gate continuation, or a control follow-up. */
  readonly followUp: string;
  readonly checks: ReadonlyArray<PhaseCheck>;
}
