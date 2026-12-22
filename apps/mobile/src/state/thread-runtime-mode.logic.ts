// 职责：批准并停止询问、运行中调低权限模式这两个流程的纯逻辑。
// 边界：命令、草稿存储与弹窗由调用方注入，不读取应用状态，也不判断按钮是否显示。
// 不变量：线程的 runtimeMode 是唯一事实；命令失败时草稿里的选择原样保留。
import { wasBlockedByActiveTurn } from "@n9tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  type ExecutionEnvironmentCapabilities,
  isRuntimeModeAbove,
  type RuntimeMode,
} from "@n9tools/contracts";
import { msg } from "gt-react-native";

type CommandResult = AtomCommandResult<unknown, unknown>;

export interface RuntimeModePick {
  /** The composer's mode for the next message, when it differs from the thread's saved one. */
  readonly current: () => RuntimeMode | undefined;
  readonly set: (mode: RuntimeMode) => void;
  /** Drops the pick if it is still `mode`; a different one made meanwhile stays. */
  readonly release: (mode: RuntimeMode) => void;
}

type ShowFailure = (title: string, error: unknown) => void;

/** `approve` accepts the request and raises the thread to full access; the server does both or neither. */
export async function approveAndStopAsking(input: {
  readonly pick: RuntimeModePick;
  readonly approve: () => Promise<CommandResult | undefined>;
  readonly showFailure: ShowFailure;
}): Promise<void> {
  const picked = input.pick.current();
  const result = await input.approve();
  if (result?._tag === "Success") {
    // An older unsent pick would lower the thread again with the next message.
    if (picked !== undefined) input.pick.release(picked);
  } else if (result !== undefined && !isAtomCommandInterrupted(result)) {
    input.showFailure(msg("Failed to submit approval decision."), squashAtomCommandFailure(result));
  }
}

/**
 * Picks the thread's permission mode. The next message saves it, except that a lower mode picked
 * while a turn runs is saved at once, so the thread asks for approval again right away.
 */
export async function pickRuntimeMode(input: {
  readonly mode: RuntimeMode;
  readonly pick: RuntimeModePick;
  readonly thread: {
    readonly runtimeMode: RuntimeMode;
    readonly runtime: { readonly activeRunId: unknown } | null;
  } | null;
  readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "stopAskingInThread"> | undefined;
  readonly save: () => Promise<CommandResult>;
  readonly showFailure: ShowFailure;
}): Promise<void> {
  const { mode, pick, thread } = input;
  pick.set(mode);
  if (
    thread?.runtime?.activeRunId == null ||
    !isRuntimeModeAbove(thread.runtimeMode, mode) ||
    input.capabilities?.stopAskingInThread !== true
  ) {
    return;
  }
  const result = await input.save();
  if (result._tag === "Success") {
    pick.release(mode);
    return;
  }
  const error = squashAtomCommandFailure(result);
  // A session that really runs in full access cannot change mid-turn; the next message saves it.
  if (isAtomCommandInterrupted(result) || wasBlockedByActiveTurn(error)) return;
  input.showFailure(msg("Could not change the permission mode"), error);
}
