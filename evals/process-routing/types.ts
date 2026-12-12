// 职责：process-routing 评测的用例形状：任务、期望路由与来源。
// 边界：只含类型；run.ts 发现 cases/ 下的文件，grade.ts 负责纯评分。
// 核心不变量：一个用例可以接受多个正确路由（等价路线），但绝不能接受枚举外的值。

import type { ProcessRoute } from "../../apps/server/src/workflows/process/router.ts";

export interface RouteCase {
  readonly id: string;
  /** 这个用例复现的真实体验来自哪里。 */
  readonly source: string;
  readonly task: string;
  /** 至少一个可接受的路由；`direct` 是琐碎任务的正确对照。 */
  readonly accept: ReadonlyArray<ProcessRoute>;
}
