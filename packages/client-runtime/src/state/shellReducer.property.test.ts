/**
 * 职责：shellReducer 乱序/缺失 patch 目标的批量归约模型检验，及 snapshot-required 状态降级性质。
 * 边界：只测纯 reducer 与纯状态转换；不创建连接、不读写缓存。
 * 不变量：批量归约等于逐事件参考模型；缺失 patch 目标不得越过缺口推进 cursor；live 立即降为 synchronizing。
 */
import {
  ProjectId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as fc from "fast-check";

import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { statusAfterSnapshotRequired, type EnvironmentShellStatus } from "./shell.ts";
import {
  applyShellStreamEvent,
  applyShellStreamEventsWithStatus,
  type ShellStreamEvent,
} from "./shellReducer.ts";

const AT = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const row = (id: string): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  lineage: { ...v2ThreadShell.lineage, rootThreadId: ThreadId.make(id) },
});
const a = row("a");
const b = row("b");
const missing = ThreadId.make("missing");
const seed: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 2,
  projects: [v2Project],
  threads: [a, b],
  archivedThreads: [],
};
const update = (
  sequence: number,
  thread: OrchestrationV2ThreadShell,
  location: "active" | "archive" = "active",
): ShellStreamEvent => ({ kind: "thread.updated", sequence, location, thread });
const remove = (sequence: number, threadId: ThreadId): ShellStreamEvent => ({
  kind: "thread.removed",
  sequence,
  location: "active",
  threadId,
});
const patched = (sequence: number, threadId: ThreadId, title: string): ShellStreamEvent => ({
  kind: "thread.patched",
  sequence,
  location: "active",
  threadId,
  patch: { title },
});
const eventArbitrary: fc.Arbitrary<ShellStreamEvent> = fc.oneof(
  fc.integer({ min: 1, max: 8 }).map((sequence) => ({ kind: "cursor" as const, sequence })),
  fc
    .tuple(
      fc.integer({ min: 1, max: 8 }),
      fc.constantFrom(a, b),
      fc.constantFrom("Alpha", "Beta"),
      fc.constantFrom<"active" | "archive">("active", "archive"),
    )
    .map(([sequence, thread, title, location]) =>
      update(sequence, { ...thread, title, updatedAt: AT }, location),
    ),
  fc
    .tuple(
      fc.integer({ min: 1, max: 8 }),
      fc.constantFrom(a.id, b.id, missing),
      fc.constantFrom("Patched", "Other"),
    )
    .map(([sequence, threadId, title]) => patched(sequence, threadId, title)),
  fc
    .tuple(fc.integer({ min: 1, max: 8 }), fc.constantFrom(a.id, b.id, missing))
    .map(([sequence, threadId]) => remove(sequence, threadId)),
  fc
    .tuple(
      fc.integer({ min: 1, max: 8 }),
      fc.constantFrom<"updated" | "removed">("updated", "removed"),
    )
    .map(([sequence, kind]): ShellStreamEvent =>
      kind === "updated"
        ? {
            kind: "project.updated",
            sequence,
            project: { ...v2Project, id: ProjectId.make("project-v2"), title: "Project 2" },
          }
        : { kind: "project.removed", sequence, projectId: v2Project.id },
    ),
);
const eventCommand = eventArbitrary.map((event): fc.Command<ReducerModel, ReducerReal> => ({
  check: () => true,
  run: (model, real) => {
    real.events.push(event);
    if (!model.blocked && event.sequence > model.snapshot.snapshotSequence) {
      if (
        event.kind === "thread.patched" &&
        event.location === "active" &&
        !model.snapshot.threads.some((thread) => thread.id === event.threadId)
      ) {
        model.blocked = true;
        model.missing = true;
      } else {
        model.snapshot = applyShellStreamEvent(model.snapshot, event);
      }
    }
    const actual = applyShellStreamEventsWithStatus(seed, real.events);
    expect(actual.snapshot).toEqual(model.snapshot);
    expect(actual.missingPatchTarget).toBe(model.missing);
    real.snapshot = actual.snapshot;
    real.missing = actual.missingPatchTarget;
  },
  toString: () => `event(${event.kind}@${event.sequence})`,
}));

interface ReducerModel {
  snapshot: OrchestrationV2ShellSnapshot;
  blocked: boolean;
  missing: boolean;
}
interface ReducerReal {
  readonly events: Array<ShellStreamEvent>;
  snapshot: OrchestrationV2ShellSnapshot;
  missing: boolean;
}

describe("shellReducer modelRun", () => {
  it("batch reducer equals sequential model on out-of-order and missing patch events", () => {
    const commands = fc.commands([eventCommand], { maxCommands: 14 });
    fc.assert(
      fc.property(commands, (generated) => {
        fc.modelRun(
          () => ({
            model: { snapshot: seed, blocked: false, missing: false } satisfies ReducerModel,
            real: { events: [], snapshot: seed, missing: false } satisfies ReducerReal,
          }),
          generated,
        );
      }),
      { numRuns: 30, seed: 31 },
    );
  });

  it("downgrades only live to synchronizing on snapshot-required", () => {
    const statusArbitrary = fc.constantFrom<EnvironmentShellStatus>(
      "empty",
      "cached",
      "synchronizing",
      "live",
    );
    const setStatus = statusArbitrary.map(
      (
        next,
      ): fc.Command<{ status: EnvironmentShellStatus }, { status: EnvironmentShellStatus }> => ({
        check: () => true,
        run: (model, real) => {
          model.status = next;
          real.status = next;
        },
        toString: () => `set(${next})`,
      }),
    );
    const required: fc.Arbitrary<
      fc.Command<{ status: EnvironmentShellStatus }, { status: EnvironmentShellStatus }>
    > = fc.constant({
      check: () => true,
      run: (model, real) => {
        const expected = model.status === "live" ? "synchronizing" : model.status;
        const actual = statusAfterSnapshotRequired(real.status);
        expect(actual).toBe(expected);
        model.status = actual;
        real.status = actual;
      },
      toString: () => "required",
    });
    const commands = fc.commands([setStatus, required], { maxCommands: 10 });
    fc.assert(
      fc.property(commands, (generated) => {
        fc.modelRun(
          () => ({
            model: { status: "live" as EnvironmentShellStatus },
            real: { status: "live" as EnvironmentShellStatus },
          }),
          generated,
        );
      }),
      { numRuns: 20, seed: 37 },
    );
  });
});
