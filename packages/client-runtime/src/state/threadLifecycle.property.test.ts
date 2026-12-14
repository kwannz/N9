/**
 * 职责：threadLifecycle 的收敛判定模型检验与过滤事件/作用域终结器下的 pending/订阅清理测试。
 * 边界：直接驱动客户端 Atom 与乐观命令包装器；不发起 RPC，不访问真实时钟。
 * 不变量：快照永不推进或行已被服务端接受时，pendingAtom 与 source/history 订阅必须清理。
 */
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t4tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as fc from "fast-check";
import { Atom, AtomRegistry } from "effect/reactivity";

import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import type { EnvironmentShellState, ShellCommandReceipt } from "./shell.ts";
import {
  createOptimisticThreadLifecycle,
  pendingUpdateSettled,
  threadAcceptedStateConverged,
} from "./threadLifecycle.ts";

const ENVIRONMENT_ID = EnvironmentId.make("lifecycle-env");
const THREAD_ID = ThreadId.make("lifecycle-thread");
const CLIENT_TIME = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const SERVER_TIME = DateTime.makeUnsafe("2026-09-12T10:00:05.000Z");
const row = (overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: THREAD_ID,
  lineage: { ...v2ThreadShell.lineage, rootThreadId: THREAD_ID },
  ...overrides,
});
const acceptedRow = row({ settledOverride: "settled", settledAt: CLIENT_TIME });
const serverAcceptedRow = row({ settledOverride: "settled", settledAt: SERVER_TIME });
const renamedRow = row({ title: "Renamed remotely" });
const snapshotOf = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  snapshotSequence: number,
): OrchestrationV2ShellSnapshot => ({
  ...v2ShellSnapshot,
  snapshotSequence,
  threads,
});

describe("threadLifecycle convergence modelRun", () => {
  type RowKind = "old" | "renamed" | "accepted" | "absent";
  interface Model {
    snapshotSeq: number;
    latestSequence: number;
    historyDefined: boolean;
    historyInvalidated: boolean;
    rowKind: RowKind;
    released: boolean;
  }
  interface Real {
    snapshotSeq: number;
    latestSequence: number;
    historyDefined: boolean;
    historyInvalidated: boolean;
    rowKind: RowKind;
    snapshotNull: boolean;
  }
  const sequence = 10;
  const expectedReleased = (model: Model): boolean => {
    if (model.released) return true;
    if (model.historyInvalidated) return true;
    if (model.rowKind === "absent" || model.rowKind === "accepted") return true;
    if (model.snapshotSeq >= sequence) return true;
    return !model.historyDefined && model.snapshotSeq < model.latestSequence;
  };
  const command = (
    kind: "advance" | "rewind" | "rename" | "accept" | "absent" | "historyOff" | "invalidate",
  ): fc.Command<Model, Real> => ({
    check: () => true,
    run: (model, real) => {
      if (kind === "advance") {
        model.snapshotSeq = sequence;
        real.snapshotSeq = sequence;
      } else if (kind === "rewind") {
        model.latestSequence = 5;
        real.latestSequence = 5;
        model.snapshotSeq = 4;
        real.snapshotSeq = 4;
      } else if (kind === "rename") {
        model.rowKind = "renamed";
        real.rowKind = "renamed";
      } else if (kind === "accept") {
        model.rowKind = "accepted";
        real.rowKind = "accepted";
      } else if (kind === "absent") {
        model.rowKind = "absent";
        real.rowKind = "absent";
      } else if (kind === "historyOff") {
        model.historyDefined = false;
        real.historyDefined = false;
      } else {
        model.historyInvalidated = true;
        real.historyInvalidated = true;
      }
      const current =
        real.rowKind === "old"
          ? row()
          : real.rowKind === "renamed"
            ? renamedRow
            : real.rowKind === "accepted"
              ? serverAcceptedRow
              : null;
      const snapshot = real.snapshotNull
        ? null
        : snapshotOf(current === null ? [] : [current], real.snapshotSeq);
      const actualConverged =
        current === null ? true : threadAcceptedStateConverged(acceptedRow, current);
      const actual = pendingUpdateSettled({
        snapshot,
        sequence,
        latestSequence: real.latestSequence,
        historyDefined: real.historyDefined,
        historyInvalidated: real.historyInvalidated,
        converged: actualConverged,
      });
      const expected = expectedReleased(model);
      if (actual !== expected) {
        throw new Error(`settle mismatch: expected ${expected}, got ${actual}`);
      }
      model.released = expected;
      if (expected) real.snapshotNull = true;
    },
    toString: () => kind,
  });
  it("releases pending on converged rows or invalidated history even with a frozen cursor", () => {
    const commands = fc.commands(
      [
        fc.constantFrom(
          command("advance"),
          command("rewind"),
          command("rename"),
          command("accept"),
          command("absent"),
          command("historyOff"),
          command("invalidate"),
        ),
      ],
      { maxCommands: 12 },
    );
    fc.assert(
      fc.property(commands, (generated) => {
        fc.modelRun(
          () => ({
            model: {
              snapshotSeq: 4,
              latestSequence: 4,
              historyDefined: true,
              historyInvalidated: false,
              rowKind: "old",
              released: false,
            } satisfies Model,
            real: {
              snapshotSeq: 4,
              latestSequence: 4,
              historyDefined: true,
              historyInvalidated: false,
              rowKind: "old",
              snapshotNull: false,
            } satisfies Real,
          }),
          generated,
        );
      }),
      { numRuns: 25, seed: 23 },
    );
  });
});

const trackedRegistry = (registry: AtomRegistry.AtomRegistry) => {
  const stats = { subscribes: 0, unsubscribes: 0 };
  const wrapped = new Proxy(registry, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "subscribe") {
        return (...args: Parameters<AtomRegistry.AtomRegistry["subscribe"]>) => {
          stats.subscribes += 1;
          const unsubscribe = target.subscribe(...args);
          let active = true;
          return () => {
            if (!active) return;
            active = false;
            stats.unsubscribes += 1;
            unsubscribe();
          };
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AtomRegistry.AtomRegistry;
  return { registry: wrapped, stats };
};

const makeLifecycleHarness = Effect.fn("TestThreadLifecycle.makeHarness")(function* () {
  const sourceAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(snapshotOf([row()], 4)),
  );
  const historyAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState["commandHistory"]>(undefined),
  );
  const lifecycle = createOptimisticThreadLifecycle(sourceAtom, historyAtom);
  const realRegistry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => realRegistry.dispose()));
  const { registry, stats } = trackedRegistry(realRegistry);
  const source = sourceAtom(ENVIRONMENT_ID);
  const reply = yield* Deferred.make<ShellCommandReceipt>();
  const wrapped = lifecycle.wrap(
    {
      label: "test:settle",
      run: () => Deferred.await(reply),
    },
    (thread, _input, now) => ({
      ...thread,
      settledOverride: "settled",
      settledAt: now,
    }),
  );
  return {
    registry,
    realRegistry,
    stats,
    source,
    reply,
    lifecycle,
    wrapped,
    target: {
      environmentId: ENVIRONMENT_ID,
      input: { threadId: THREAD_ID },
    },
  };
});

describe("threadLifecycle pending and subscription cleanup", () => {
  it.effect("clears pendingAtom and unsubscribes when filtered events freeze the cursor", () =>
    Effect.gen(function* () {
      const h = yield* makeLifecycleHarness();
      const pendingAtom = h.lifecycle.pendingThreadIdsAtom(ENVIRONMENT_ID);
      const running = yield* Effect.forkChild(h.wrapped.run(h.registry, h.target), {
        startImmediately: true,
      });
      yield* Deferred.succeed(h.reply, {
        value: { sequence: 10 },
        dispatched: undefined,
      });
      yield* Fiber.join(running);
      expect([...h.registry.get(pendingAtom)]).toEqual([THREAD_ID]);
      expect(h.stats.subscribes).toBe(2);
      expect(h.stats.unsubscribes).toBe(0);

      // Filtered events never advance the cursor below sequence, but the row converges.
      h.realRegistry.set(h.source, snapshotOf([renamedRow], 4));
      expect([...h.registry.get(pendingAtom)]).toEqual([THREAD_ID]);
      h.realRegistry.set(h.source, snapshotOf([serverAcceptedRow], 4));
      expect([...h.registry.get(pendingAtom)]).toEqual([]);
      expect(h.stats.unsubscribes).toBe(2);
      const snapshot = h.lifecycle.snapshotAtom(ENVIRONMENT_ID);
      expect(h.registry.get(snapshot)).toBe(h.realRegistry.get(h.source));
      const subs = h.stats.subscribes;
      h.realRegistry.set(h.source, snapshotOf([renamedRow], 4));
      expect(h.stats.subscribes).toBe(subs);
      expect(h.stats.unsubscribes).toBe(2);
    }),
  );

  it.effect("scope finalizer clears a pending update that never converges", () =>
    Effect.gen(function* () {
      const h = yield* makeLifecycleHarness();
      const pendingAtom = h.lifecycle.pendingThreadIdsAtom(ENVIRONMENT_ID);
      const innerScope = yield* Scope.make();
      const running = yield* Effect.forkChild(
        Effect.provideService(h.wrapped.run(h.registry, h.target), Scope.Scope, innerScope),
        { startImmediately: true },
      );
      yield* Deferred.succeed(h.reply, {
        value: { sequence: 10 },
        dispatched: undefined,
      });
      yield* Fiber.join(running);
      expect([...h.registry.get(pendingAtom)]).toEqual([THREAD_ID]);
      expect(h.stats.subscribes).toBe(2);
      yield* Scope.close(innerScope, Exit.void);
      expect([...h.registry.get(pendingAtom)]).toEqual([]);
      expect(h.stats.unsubscribes).toBe(2);
    }),
  );

  it.effect("an authoritative snapshot that trims the row releases the pending update", () =>
    Effect.gen(function* () {
      const h = yield* makeLifecycleHarness();
      const pendingAtom = h.lifecycle.pendingThreadIdsAtom(ENVIRONMENT_ID);
      const running = yield* Effect.forkChild(h.wrapped.run(h.registry, h.target), {
        startImmediately: true,
      });
      yield* Deferred.succeed(h.reply, {
        value: { sequence: 10 },
        dispatched: undefined,
      });
      yield* Fiber.join(running);
      h.realRegistry.set(h.source, snapshotOf([], 3));
      expect([...h.registry.get(pendingAtom)]).toEqual([]);
      expect(h.stats.unsubscribes).toBe(2);
    }),
  );
});
