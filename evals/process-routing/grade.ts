// 职责：process-routing 的纯评分器：把模型给出的路由与用例的可接受集合对照。
// 边界：不联网、不读文件；枚举外的值单独记一条问题。
// 核心不变量：同一输入与期望得到同一问题列表；非法枚举永远算失败。

import type { ProcessRoute } from "../../apps/server/src/workflows/process/router.ts";
import type { RouteCase } from "./types.ts";

export function gradeRoute(
  raw: string | undefined,
  entry: Pick<RouteCase, "accept">,
  validRoutes: ReadonlyArray<ProcessRoute>,
): ReadonlyArray<string> {
  if (raw === undefined) return ["The reply was not one of the routing values."];
  if (!(validRoutes as ReadonlyArray<string>).includes(raw)) {
    return [`"${raw}" is outside the routing enum.`];
  }
  return (entry.accept as ReadonlyArray<string>).includes(raw)
    ? []
    : [`Expected one of ${entry.accept.join(", ")} but got "${raw}".`];
}
