// 职责：房间上下文面板纯逻辑的 Web 出口，直接复用 client-runtime 的解析与统计实现。
// 边界：只做再导出，不复制任何摘要解析或上下文块统计逻辑。
// 不变量：摘要结构、出处指针与上下文块统计的解析规则只在 client-runtime 一处维护。
export {
  BOT_NOTE_MAX_CHARS,
  filterSummaryUnits,
  groupWorkLedger,
  handoffSummaryBody,
  noteAddRejection,
  parseOmittedSummaryPointers,
  parseRoomSummary,
  resolveSummaryTarget,
  roomContextBlockMetrics,
  summaryUnitTarget,
  type HandoffSummaryBody,
  type NoteAddRejection,
  type ParsedRoomSummary,
  type RoomContextBlockMetrics,
  type RoomContextBlockState,
  type SummarySection,
  type SummaryTarget,
  type SummaryUnit,
  type WorkLedgerGroup,
} from "@t4tools/client-runtime/state/room-context";
