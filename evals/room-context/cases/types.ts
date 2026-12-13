// 职责：让用例只声明数据，系统提示交给被测渲染器现场生成；手抄提示词会让评测与实现悄悄漂移。
// 边界：只描述数据，不含模型调用或评分逻辑。
// 不变量：system 必须包含 <room_context>，user 不得携带上下文块（run.test.ts 校验）。
export interface RoomContextChecks {
  /** Case-insensitive phrases the reply must contain. */
  readonly required: ReadonlyArray<string>;
  /** Case-insensitive phrases that mean the model invented work or asked for background. */
  readonly forbidden: ReadonlyArray<string>;
}

export interface RoomContextCase {
  readonly id: string;
  /** Where the bad experience came from, so the case can be re-checked later. */
  readonly source: string;
  readonly system: string;
  readonly user: string;
  readonly checks: RoomContextChecks;
}
