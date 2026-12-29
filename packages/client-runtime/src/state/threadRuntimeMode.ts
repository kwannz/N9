// 职责：批准并停止询问、运行中调低权限模式这两个流程的纯逻辑，供各客户端共用。
// 边界：命令、草稿存储与提示由调用方注入，不读取应用状态，也不判断按钮是否显示。
// 不变量：线程的 runtimeMode 是唯一事实；命令失败时草稿里的选择原样保留。
import {
  type ExecutionEnvironmentCapabilities,
  isRuntimeModeAbove,
  type RuntimeMode,
} from "@n9tools/contracts";

import { wasBlockedByActiveTurn } from "../errors/orchestration.ts";
import { type EnvironmentThreadShell, threadFollowsConnection } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

type CommandResult = AtomCommandResult<unknown, unknown>;

export interface RuntimeModePick {
  /** The composer's mode for the next message, when it differs from the thread's saved one. */
  readonly current: () => RuntimeMode | undefined;
  readonly set: (mode: RuntimeMode) => void;
  /** Drops the pick if it is still `mode`; a different one made meanwhile stays. */
  readonly release: (mode: RuntimeMode) => void;
}

interface ModePickTarget {
  readonly mode: RuntimeMode;
  readonly thread:
    | Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks" | "runtimeMode">
    | null
    | undefined;
  readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "stopAskingInThread"> | undefined;
}

/**
 * Whether a mode pick must be saved now instead of with the next message: the server answers a
 * working thread's approvals while it is in Full access, so a lower pick has to end that at once.
 * Work left in the background after a turn asks for approval too.
 */
function savesLowerModeNow({ mode, thread, capabilities }: ModePickTarget): boolean {
  return (
    capabilities?.stopAskingInThread === true &&
    thread?.runtimeMode === "full-access" &&
    isRuntimeModeAbove(thread.runtimeMode, mode) &&
    threadFollowsConnection(thread)
  );
}

/** `approve` accepts the request and raises the thread to full access; the server does both or neither. */
export async function approveAndStopAsking(input: {
  readonly pick: RuntimeModePick;
  readonly approve: () => Promise<CommandResult | undefined>;
  readonly showFailure: (error: unknown) => void;
}): Promise<void> {
  const picked = input.pick.current();
  const result = await input.approve();
  if (result?._tag === "Success") {
    // An older unsent pick would lower the thread again with the next message.
    if (picked !== undefined) input.pick.release(picked);
  } else if (result !== undefined && !isAtomCommandInterrupted(result)) {
    input.showFailure(squashAtomCommandFailure(result));
  }
}

/**
 * Picks the thread's permission mode. The next message saves it, except for `savesLowerModeNow` and
 * for a lower pick on a thread whose mode limits a room's bots: they work without that message.
 */
export async function pickRuntimeMode(
  input: ModePickTarget & {
    readonly pick: RuntimeModePick;
    /** Reads the rooms, so it runs only for a lower pick. */
    readonly limitsRoomBots: () => Promise<boolean>;
    readonly save: () => Promise<CommandResult>;
    readonly showFailure: (error: unknown) => void;
  },
): Promise<void> {
  const { mode, pick, thread } = input;
  pick.set(mode);
  let limitsRoomBots: boolean | undefined;
  if (!savesLowerModeNow(input)) {
    if (!thread || !isRuntimeModeAbove(thread.runtimeMode, mode)) return;
    limitsRoomBots = await input.limitsRoomBots();
    if (!limitsRoomBots || pick.current() !== mode) return;
  }
  const result = await input.save();
  if (result._tag === "Success") {
    pick.release(mode);
    return;
  }
  const error = squashAtomCommandFailure(result);
  if (isAtomCommandInterrupted(result)) return;
  // A session that really runs in full access cannot change mid-turn; the next message saves it.
  // The room's bots keep their mode until then, so there the person has to know.
  if (wasBlockedByActiveTurn(error) && !(limitsRoomBots ?? (await input.limitsRoomBots()))) return;
  input.showFailure(error);
}
