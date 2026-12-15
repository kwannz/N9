// 职责：线程级流程模式的纯逻辑，算出生效值与 settings patch。
// 边界：只依赖 contracts 类型；不读客户端状态，也不发 RPC。
// 不变量：显式覆盖优先于 processModeDefault；patch 只带当前线程的键，服务端按键合并。
import type { ServerSettingsPatch, ThreadId } from "@n9tools/contracts";

export interface ProcessModeSettings {
  readonly processModeDefault: boolean;
  readonly processModeByThread: Readonly<Record<string, boolean>>;
}

/** 线程的生效流程模式：有覆盖用覆盖，否则跟全局默认。 */
export function effectiveProcessMode(settings: ProcessModeSettings, threadId: ThreadId): boolean {
  return Object.hasOwn(settings.processModeByThread, threadId)
    ? (settings.processModeByThread[threadId] ?? settings.processModeDefault)
    : settings.processModeDefault;
}

/** 只写当前线程的覆盖；其他线程的键由服务端保留。 */
export function processModeSettingsPatch(
  threadId: ThreadId,
  enabled: boolean,
): ServerSettingsPatch {
  return { processModeByThread: { [threadId]: enabled } };
}
