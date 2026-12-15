/**
 * 职责：Nitro 端上下文面板纯逻辑出口，复用 client-runtime 的摘要解析与过滤，并保留扁平工作分组契约。
 * 边界：只做再导出与账本分组适配，不复制摘要解析、出处解析或成员过滤规则。
 * 核心不变量：摘要与指针规则只在 client-runtime 一处维护；分组按成员顺序且仅含当前成员的未完成项。
 */
import type { RoomMember, RoomWorkItem, RoomWorkLedger } from "@n9tools/contracts";
import { groupWorkLedger as groupRuntimeWorkLedger } from "@n9tools/client-runtime/state/room-context";

export {
  filterSummaryUnits,
  parseRoomSummary,
  resolveSummaryTarget,
  summaryUnitTarget,
  type ParsedRoomSummary,
  type SummarySection,
  type SummaryTarget,
  type SummaryUnit,
} from "@n9tools/client-runtime/state/room-context";

export interface WorkLedgerGroup {
  readonly memberId: string;
  readonly name: string;
  readonly items: ReadonlyArray<RoomWorkItem>;
}

export function groupWorkLedger(
  ledger: RoomWorkLedger,
  members: ReadonlyArray<Pick<RoomMember, "memberId" | "name">>,
): ReadonlyArray<WorkLedgerGroup> {
  return groupRuntimeWorkLedger(ledger, members).map((group) => ({
    memberId: group.memberId,
    name: group.name,
    items: [...group.owe, ...group.waiting, ...group.handoffs],
  }));
}
