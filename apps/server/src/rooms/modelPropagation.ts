// 职责：在 Bot / 成员默认模型变更时，仅对仍沿用旧 effective defaultModel 的活跃线程派发 thread.model-selection.set。
// 边界：只发命令并忽略单线程派发错误，不修改用户手选的模型。
// oxlint-disable effecttsgo/node-builtin-import -- Command ids need a per-dispatch unique suffix.
import * as NodeCrypto from "node:crypto";
import { CommandId, ThreadId, type ModelSelection } from "@n9tools/contracts";
import { modelSelectionsEqual } from "@n9tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

export interface ThreadModelUpdate {
  readonly threadId: ThreadId;
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

export function threadModelUpdate(
  threadId: ThreadId,
  previous: ModelSelection,
  next: ModelSelection,
): ThreadModelUpdate | null {
  return modelSelectionsEqual(previous, next) ? null : { threadId, previous, next };
}

export const dispatchThreadModelSelectionUpdates = Effect.fn(
  "modelPropagation.dispatchThreadModelSelectionUpdates",
)(function* (input: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
  readonly updates: ReadonlyArray<ThreadModelUpdate>;
}) {
  if (input.threads === undefined) return;
  for (const update of input.updates) {
    if (modelSelectionsEqual(update.previous, update.next)) continue;
    const records = yield* input.threads.getThreadRecords(update.threadId, []).pipe(Effect.option);
    if (Option.isNone(records)) continue;
    const current = (
      records.value as
        | { readonly thread?: { readonly modelSelection?: ModelSelection } }
        | null
        | undefined
    )?.thread?.modelSelection;
    if (current === undefined || !modelSelectionsEqual(current, update.previous)) continue;
    yield* input.threads
      .dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`model-sync:${update.threadId}:${NodeCrypto.randomUUID()}`),
        threadId: update.threadId,
        modelSelection: update.next,
      })
      .pipe(Effect.ignore);
  }
});
