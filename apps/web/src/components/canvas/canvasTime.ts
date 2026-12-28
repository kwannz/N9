// 职责：画布里毫秒时长的显示与输入换算。
// 边界：只做文本转换，不裁剪范围；上下限由工作区决定。
// 不变量：输入框显示的秒数再读回来得到同一毫秒值。

/** "3.0s", for reading. */
export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** "3.0" or "4.033", for editing: at least one decimal, and no digit lost. */
export function secondsInputValue(ms: number): string {
  return ms % 100 === 0 ? (ms / 1000).toFixed(1) : String(ms / 1000);
}
