/**
 * 职责：线程行命令的乐观更新生命周期：先展示预期状态，回复后等待快照收敛或重放失效再清理。
 * 边界：只读写客户端原子状态与 registry 订阅；不发起 RPC，不持久化。
 * 不变量：pendingAtom 条目与 source/history 订阅必须成对创建并在收敛、失效或作用域结束时清理。
 */
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { Atom } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";
import { sameData } from "./sameData.ts";
import {
  type EnvironmentShellState,
  type ShellCommandReceipt,
  shellCommandHistoryInvalidated,
} from "./shell.ts";

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  sequence?: number;
}

export interface PendingUpdateSettleInput {
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly sequence: number;
  readonly latestSequence: number;
  readonly historyDefined: boolean;
  readonly historyInvalidated: boolean;
  readonly converged: boolean;
}

export function pendingUpdateSettled(input: PendingUpdateSettleInput): boolean {
  if (input.historyInvalidated || input.snapshot === null || input.converged) return true;
  if (input.snapshot.snapshotSequence >= input.sequence) return true;
  return !input.historyDefined && input.snapshot.snapshotSequence < input.latestSequence;
}

function sameAcceptedValue(expected: unknown, actual: unknown, field?: string): boolean {
  if (expected === actual) return true;
  if (expected == null || actual == null) return expected === actual;
  if (typeof expected !== "object" || typeof actual !== "object") return false;
  if (DateTime.isDateTime(expected) && DateTime.isDateTime(actual)) {
    // Event timestamps come from the server clock; the accepted preview uses the client clock.
    if (field?.endsWith("At") === true) return true;
    return DateTime.toEpochMillis(expected) === DateTime.toEpochMillis(actual);
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length)
      return false;
    return expected.every((value, index) => sameAcceptedValue(value, actual[index]));
  }
  const prototype = Object.getPrototypeOf(expected);
  if (prototype !== Object.prototype && prototype !== null) return sameData(expected, actual);
  if (Object.getPrototypeOf(actual) !== prototype) return false;
  const left = expected as Record<string, unknown>;
  const right = actual as Record<string, unknown>;
  for (const key in left) {
    if (!sameAcceptedValue(left[key], right[key], key)) return false;
  }
  for (const key in right) {
    if (right[key] !== undefined && !Object.hasOwn(left, key)) return false;
  }
  return true;
}

export function threadAcceptedStateConverged(
  accepted: OrchestrationV2ThreadShell | null,
  current: OrchestrationV2ThreadShell | null,
): boolean {
  if (current === null) return true;
  if (accepted === null) return false;
  return sameAcceptedValue(accepted, current);
}

export const DEFAULT_CONFIRM_TTL_MS = 30_000;

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  commandHistoryAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
  options: { readonly confirmTtlMs?: number } = {},
) {
  const confirmTtlMs = options.confirmTtlMs ?? DEFAULT_CONFIRM_TTL_MS;
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const pending = get(pendingAtom(environmentId));
      if (snapshot === null || pending.length === 0) return snapshot;
      const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
      for (const update of pending) {
        if (update.sequence !== undefined && update.sequence <= snapshot.snapshotSequence) continue;
        const updates = byThread.get(update.threadId) ?? [];
        updates.push(update);
        byThread.set(update.threadId, updates);
      }
      if (byThread.size === 0) return snapshot;
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          (byThread.get(thread.id) ?? []).reduce(
            (current, update) => update.apply(current),
            thread,
          ),
        ),
      };
    }),
  );

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(get(pendingAtom(environmentId)).map((update) => update.threadId)),
    ),
  );

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      ShellCommandReceipt,
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Input },
    ShellCommandReceipt["value"],
    E
  > {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          const now = DateTime.nowUnsafe();
          const pending = pendingAtom(target.environmentId);
          const source = sourceSnapshotAtom(target.environmentId);
          const history = commandHistoryAtom(target.environmentId);
          let latestSequence = registry.get(source)?.snapshotSequence ?? -Infinity;
          const update: PendingThreadUpdate = {
            threadId: target.input.threadId,
            apply: (thread) => apply(thread, target.input, now, update.sequence !== undefined),
          };
          const remove = () =>
            registry.update(pending, (current) =>
              current.includes(update) ? current.filter((item) => item !== update) : current,
            );
          // Stays applied after the reply until a snapshot at or past its sequence replaces it,
          // the row already reflects the accepted change (filtered events may never advance the
          // cursor), or the shell rewinds past the event log the reply refers to.
          const confirm = ({ value: { sequence }, dispatched }: ShellCommandReceipt) =>
            Effect.suspend(() =>
              Effect.gen(function* () {
                update.sequence = sequence;
                registry.update(pending, (current) => [...current]);
                let active = true;
                let timer: ReturnType<typeof setTimeout> | undefined;
                let unsubscribeSource: () => void = () => {};
                let unsubscribeHistory: () => void = () => {};
                const cleanup = () => {
                  if (!active) return;
                  active = false;
                  if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                  }
                  unsubscribeSource();
                  unsubscribeHistory();
                  remove();
                };
                const reconcile = () => {
                  if (!active) return;
                  const snapshot = registry.get(source);
                  const currentHistory = registry.get(history);
                  const thread = snapshot?.threads.find(
                    (candidate) => candidate.id === target.input.threadId,
                  );
                  const accepted =
                    thread === undefined ? null : apply(thread, target.input, now, true);
                  if (
                    pendingUpdateSettled({
                      snapshot,
                      sequence,
                      latestSequence,
                      historyDefined: currentHistory !== undefined,
                      historyInvalidated: shellCommandHistoryInvalidated(
                        dispatched,
                        currentHistory,
                      ),
                      converged: threadAcceptedStateConverged(accepted, thread ?? null),
                    })
                  ) {
                    cleanup();
                  } else if (snapshot !== null) {
                    latestSequence = snapshot.snapshotSequence;
                  }
                };
                if (active) {
                  unsubscribeSource = registry.subscribe(source, reconcile);
                  if (!active) unsubscribeSource();
                }
                if (active) {
                  unsubscribeHistory = registry.subscribe(history, reconcile);
                  if (!active) unsubscribeHistory();
                }
                reconcile();
                if (active) {
                  const scope = yield* Effect.serviceOption(Scope.Scope);
                  if (active) {
                    if (Option.isSome(scope)) {
                      yield* Scope.addFinalizer(scope.value, Effect.sync(cleanup));
                    } else {
                      // Without a caller-provided Scope the confirm effect outlives `runAtomCommand`
                      // completion, so bound the pending overlay and subscriptions with a timer.
                      // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- A host timer fallback for callers without Scope, after confirm returns.
                      timer = setTimeout(cleanup, Math.max(0, confirmTtlMs));
                    }
                  }
                }
              }),
            );
          registry.update(pending, (current) => [...current, update]);
          return command.run(registry, target).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? confirm(exit.value) : Effect.sync(remove),
            ),
            Effect.map(({ value }) => value),
          );
        }),
    };
  }

  return { snapshotAtom, pendingThreadIdsAtom, wrap };
}
