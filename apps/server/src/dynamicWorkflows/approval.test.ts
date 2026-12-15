// 职责：审批策略与真实存储属性测试：运行模式 × 已记住的（项目, 名称, 摘要）三元组。
// 边界：只读 approval.ts 的策略与 runStore 的许可表；不启动运行、不接触线程服务。
// 不变量：Full access 永不询问；只有 Auto 会被精确三元组的「始终」放行；其余模式每次都问。

import { assert, it } from "@effect/vitest";
import { isRuntimeModeAbove, RuntimeMode } from "@n9tools/contracts";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as fc from "fast-check";

import F005 from "../persistence/ForkMigrations/F005_DynamicWorkflows.ts";
import { cappedRuntimeMode } from "./agentPort.ts";
import { approvalPolicy, isLargeRun, largeRunReminder } from "./approval.ts";
import { makeStore, type DynamicWorkflowStore } from "./runStore.ts";

const MODES = RuntimeMode.literals;

// I32/I33 的策略面：对运行模式的整个有限域枚举，而不是只点测四种情形。
it("asks exactly where the alignment table says, for every runtime mode", () => {
  for (const runtimeMode of MODES) {
    for (const remembered of [false, true]) {
      for (const ultracode of [false, true]) {
        const decision = approvalPolicy({ runtimeMode, remembered, ultracode });
        if (runtimeMode === "full-access") {
          assert.strictEqual(decision, "allow", "full access never asks");
        } else if (runtimeMode === "auto") {
          assert.strictEqual(
            decision,
            remembered || ultracode ? "allow" : "ask",
            "auto asks only the first time unless Ultracode's standing licence or a remembered digest applies",
          );
        } else {
          assert.strictEqual(decision, "ask", `${runtimeMode} asks every time`);
        }
      }
    }
  }
});

it("remembers only within one exact (project, name, digest) triple", () => {
  const projects = ["/a", "/b"];
  const names = ["alpha", "beta"];
  const digests = ["d1", "d2"];
  for (const runtimeMode of MODES) {
    for (const project of projects) {
      for (const name of names) {
        for (const digest of digests) {
          for (const rememberedProject of projects) {
            for (const rememberedName of names) {
              for (const rememberedDigest of digests) {
                const remembered =
                  rememberedProject === project &&
                  rememberedName === name &&
                  rememberedDigest === digest;
                const decision = approvalPolicy({ runtimeMode, remembered, ultracode: false });
                if (runtimeMode === "auto" && rememberedProject === project) {
                  // Only the exact triple suppresses the question.
                  assert.strictEqual(
                    decision,
                    rememberedName === name && rememberedDigest === digest ? "allow" : "ask",
                  );
                }
              }
            }
          }
        }
      }
    }
  }
});

it("never caps an agent above its initiating thread, for every pair of modes", () => {
  for (const parent of MODES) {
    assert.strictEqual(cappedRuntimeMode(parent), parent);
    for (const requested of MODES) {
      const capped = cappedRuntimeMode(parent, requested);
      assert.isFalse(isRuntimeModeAbove(capped, parent), `${requested} must not exceed ${parent}`);
      assert.strictEqual(capped, isRuntimeModeAbove(requested, parent) ? parent : requested);
    }
  }
});

it("warns about large runs without blocking them", () => {
  assert.isFalse(isLargeRun({}));
  assert.isFalse(isLargeRun({ estimatedAgents: 25, estimatedTokens: 1_500_000 }));
  assert.isTrue(isLargeRun({ estimatedAgents: 26 }));
  assert.isTrue(isLargeRun({ estimatedTokens: 1_500_001 }));
  // The reminder is advisory: policy never reads it.
  assert.strictEqual(
    approvalPolicy({ runtimeMode: "full-access", remembered: false, ultracode: false }),
    "allow",
  );
});

it("suppresses the large-run reminder only while Ultracode is on", () => {
  const runs = [
    { estimatedAgents: 0, estimatedTokens: 0 },
    { estimatedAgents: 26, estimatedTokens: 0 },
    { estimatedAgents: 0, estimatedTokens: 1_500_001 },
    { estimatedAgents: 1_000, estimatedTokens: 99_000_000 },
  ] as const;
  for (const run of runs) {
    const large = isLargeRun(run);
    assert.strictEqual(largeRunReminder({ ...run, ultracode: false }), large);
    assert.isFalse(largeRunReminder({ ...run, ultracode: true }));
  }
  // Suppressing the reminder never changes the approval decision; the Ultracode licence is
  // separate and only relaxes Auto.
  for (const runtimeMode of MODES) {
    assert.strictEqual(
      approvalPolicy({ runtimeMode, remembered: false, ultracode: false }),
      runtimeMode === "full-access" ? "allow" : "ask",
    );
  }
});

it("Ultracode skips only Auto's first confirmation, never a supervised card", () => {
  for (const runtimeMode of MODES) {
    const without = approvalPolicy({ runtimeMode, remembered: false, ultracode: false });
    const withUltracode = approvalPolicy({ runtimeMode, remembered: false, ultracode: true });
    if (runtimeMode === "auto") assert.strictEqual(withUltracode, "allow");
    else assert.strictEqual(withUltracode, without, `${runtimeMode} is unchanged by Ultracode`);
  }
});

const PROJECTS = ["/repo/a", "/repo/b", "/repo/a/b"] as const;
const NAMES = ["audit", "deploy", "A"] as const;
const DIGESTS = ["digest-1", "digest-2", "digest-10"] as const;

type ApprovalTriple = {
  readonly projectPath: (typeof PROJECTS)[number];
  readonly workflowName: (typeof NAMES)[number];
  readonly scriptDigest: (typeof DIGESTS)[number];
};

const triples: ReadonlyArray<ApprovalTriple> = PROJECTS.flatMap((projectPath) =>
  NAMES.flatMap((workflowName) =>
    DIGESTS.map((scriptDigest) => ({ projectPath, workflowName, scriptDigest })),
  ),
);
const tripleKey = (triple: ApprovalTriple): string =>
  `${triple.projectPath}\u0000${triple.workflowName}\u0000${triple.scriptDigest}`;

const approvalTuple = fc.record({
  projectPath: fc.constantFrom(...PROJECTS),
  workflowName: fc.constantFrom(...NAMES),
  scriptDigest: fc.constantFrom(...DIGESTS),
});

/** 每次跑一个独立的 :memory: 数据库，走真实建表、写入与查询，不用替身记忆。 */
const withStore = <A>(
  body: (store: DynamicWorkflowStore) => Effect.Effect<A, SqlError.SqlError>,
): Effect.Effect<A> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* F005;
    return yield* body(makeStore(sql));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })), Effect.orDie);

it.effect(
  "∀ (project, name, digest, mode): only the exact stored triple turns Auto's ask into an allow",
  () =>
    Effect.gen(function* () {
      // 先把整个有限域的真实存储结果算出来，再让 fast-check 在域内任意抽样断言策略。
      const rememberedMatrix = new Map<string, boolean>();
      yield* Effect.forEach(
        triples,
        (stored) =>
          withStore((store) =>
            Effect.gen(function* () {
              yield* store.rememberApproval(stored);
              yield* Effect.forEach(
                triples,
                (asked) =>
                  Effect.gen(function* () {
                    const remembered = yield* store.isApprovalRemembered(asked);
                    rememberedMatrix.set(`${tripleKey(stored)}|${tripleKey(asked)}`, remembered);
                  }),
                { discard: true },
              );
            }),
          ),
        { discard: true },
      );
      assert.strictEqual(rememberedMatrix.size, triples.length * triples.length);

      fc.assert(
        fc.property(
          approvalTuple,
          approvalTuple,
          fc.constantFrom(...MODES),
          (stored, asked, runtimeMode) => {
            const key = `${tripleKey(stored)}|${tripleKey(asked)}`;
            const remembered = rememberedMatrix.get(key);
            assert.isDefined(remembered, `missing real storage result for ${key}`);
            const exact = tripleKey(stored) === tripleKey(asked);
            assert.strictEqual(remembered, exact, "只有精确三元组命中存储");

            const decision = approvalPolicy({ runtimeMode, remembered, ultracode: false });
            const expected =
              runtimeMode === "full-access"
                ? "allow"
                : runtimeMode === "auto"
                  ? exact
                    ? "allow"
                    : "ask"
                  : "ask";
            assert.strictEqual(
              decision,
              expected,
              `${runtimeMode} with ${exact ? "exact" : "other"}`,
            );
          },
        ),
        { numRuns: 200 },
      );
    }),
);

it.effect("stores one licence per exact triple and keeps it across a second write", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const input = { projectPath: "/repo/a", workflowName: "audit", scriptDigest: "d1" };
      yield* store.rememberApproval(input);
      yield* store.rememberApproval(input);
      const same = yield* store.isApprovalRemembered(input);
      const otherCase = yield* store.isApprovalRemembered({ ...input, workflowName: "Audit" });
      const otherDigest = yield* store.isApprovalRemembered({ ...input, scriptDigest: "d2" });
      assert.deepStrictEqual(
        { same, otherCase, otherDigest },
        { same: true, otherCase: false, otherDigest: false },
      );
    }),
  ),
);
