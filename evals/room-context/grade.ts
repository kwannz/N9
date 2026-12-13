// 职责：room-context 的确定性评分：回复必须包含的短语与不得包含的短语。
// 边界：纯字符串比较，不调用模型；大小写与多余空白被归一化。
// 不变量：同一回复同一用例两次评分结果相同；禁止短语命中即失败。
import type { RoomContextChecks } from "./cases/types.ts";

const normalize = (text: string): string => text.toLowerCase().replace(/\s+/gu, " ").trim();

export function gradeRoomReply(reply: string, checks: RoomContextChecks): ReadonlyArray<string> {
  const text = normalize(reply);
  const problems: Array<string> = [];
  for (const phrase of checks.required) {
    if (!text.includes(normalize(phrase))) problems.push(`missing: ${phrase}`);
  }
  for (const phrase of checks.forbidden) {
    if (text.includes(normalize(phrase))) problems.push(`invented or asked: ${phrase}`);
  }
  return problems;
}
