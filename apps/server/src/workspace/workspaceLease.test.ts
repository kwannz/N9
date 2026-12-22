// 职责：以随机并发操作序列验证工作目录租约的互斥与无死锁。
// 边界：直接运行真实租约与真实符号链接，不涉及 Git、provider 或任何替身。
// 核心不变量：移动分支时没有回合正在启动；删除目录时没有任何其他持有者；所有操作最终完成。

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as fc from "fast-check";

import {
  withGitActionLease,
  withGitCheckoutLease,
  withSharedCheckoutStartLeases,
  withTerminalLease,
  withTurnStartLease,
  withWorkspaceLease,
} from "./workspaceLease.ts";

// "alias" names the same folder as "a", so one operation can list a checkout twice.
const folders = ["a", "b", "c", "alias"] as const;
const folder = fc.constantFrom(...folders);
const hold = fc.integer({ min: 0, max: 4 });
const operation = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("shared-start" as const),
      roots: fc.shuffledSubarray([...folders], { minLength: 1 }),
      hold,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("task-folder-start" as const),
      root: folder,
      roots: fc.shuffledSubarray([...folders]),
      hold,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constantFrom(
        "worktree-start" as const,
        "switch" as const,
        "commit" as const,
        "feature-branch-commit" as const,
        "terminal" as const,
        "remove" as const,
      ),
      root: folder,
      hold,
    }),
  },
);
const realName = (root: (typeof folders)[number]) => (root === "alias" ? "a" : root);
type Activity = "start" | "worktree-start" | "move" | "commit" | "push" | "terminal" | "remove";

/** Pairs that must never overlap on one folder; "remove" excludes everything besides. */
const conflicts: ReadonlyArray<readonly [Activity, Activity]> = [
  ["start", "move"],
  ["worktree-start", "worktree-start"],
  ["worktree-start", "move"],
  ["worktree-start", "commit"],
  ["worktree-start", "terminal"],
  ["move", "move"],
  ["move", "push"],
];

it.live("∀ concurrent operations: leases exclude conflicting work and always finish", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "n9-lease-" });
    for (const name of ["a", "b", "c"]) yield* fs.makeDirectory(path.join(base, name));
    yield* fs.symlink(path.join(base, "a"), path.join(base, "alias"));
    let startsSideBySide = 0;
    let taskFolderStarts = 0;

    for (const operations of fc.sample(fc.array(operation, { minLength: 2, maxLength: 12 }), 300)) {
      const active: Array<{ readonly name: string; readonly activity: Activity }> = [];
      const during = (
        activity: Activity,
        roots: ReadonlyArray<(typeof folders)[number]>,
        turns: number,
      ) =>
        Effect.gen(function* () {
          const entries = [...new Set(roots.map(realName))].map((name) => ({ name, activity }));
          for (const entry of entries) {
            for (const other of active.filter((candidate) => candidate.name === entry.name)) {
              const pair = [entry.activity, other.activity];
              const clash =
                pair.includes("remove") ||
                conflicts.some(
                  ([left, right]) =>
                    (pair[0] === left && pair[1] === right) ||
                    (pair[0] === right && pair[1] === left),
                );
              assert.isFalse(clash, `${pair.join(" overlapped ")}: ${JSON.stringify(operations)}`);
              if (activity === "start" && other.activity === "start") startsSideBySide++;
            }
          }
          active.push(...entries);
          for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
          for (const entry of entries) active.splice(active.indexOf(entry), 1);
        });
      yield* Effect.forEach(
        operations,
        (current) => {
          if (current.kind === "shared-start") {
            return withSharedCheckoutStartLeases(
              current.roots.map((root) => path.join(base, root)),
              during("start", current.roots, current.hold),
            );
          }
          const cwd = path.join(base, current.root);
          if (current.kind === "task-folder-start") {
            const others = current.roots.filter(
              (root) => realName(root) !== realName(current.root),
            );
            if (others.length > 0) taskFolderStarts++;
            return withTurnStartLease(
              cwd,
              Effect.all(
                [
                  during("worktree-start", [current.root], current.hold),
                  during("start", others, current.hold),
                ],
                { concurrency: "unbounded", discard: true },
              ),
              current.roots.map((root) => path.join(base, root)),
            );
          }
          const run = (activity: Activity) => during(activity, [current.root], current.hold);
          switch (current.kind) {
            case "worktree-start":
              return withTurnStartLease(cwd, run("worktree-start"));
            case "switch":
              return withGitCheckoutLease(cwd, run("move"));
            case "commit":
              return withGitActionLease(cwd, false, (local) =>
                local(run("commit")).pipe(Effect.andThen(run("push"))),
              );
            case "feature-branch-commit":
              return withGitActionLease(cwd, true, (local) =>
                local(run("move")).pipe(Effect.andThen(run("push"))),
              );
            case "terminal":
              return withTerminalLease(cwd, run("terminal"));
            case "remove":
              return withWorkspaceLease(cwd, run("remove"));
          }
        },
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.die(new Error(`Deadlock: ${JSON.stringify(operations)}`)),
        }),
      );
      assert.deepEqual(active, []);
    }
    assert.isAbove(startsSideBySide, 0);
    assert.isAbove(taskFolderStarts, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
