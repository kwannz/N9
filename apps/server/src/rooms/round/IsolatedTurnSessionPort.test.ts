// oxlint-disable effecttsgo/node-builtin-import -- creates temp directories and symlinks to verify realpath containment
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  type IsolatedReadOnlyPolicy,
  MessageId,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  PositiveInt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RoomId,
  RoomMemberInstanceId,
} from "@n9tools/contracts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  IsolatedSessionPolicyError,
  IsolatedSessionUnsupportedDriverError,
  type IsolatedTurnRequest,
  makeIsolatedTurnSessionPort,
} from "./IsolatedTurnSessionPort.ts";

const makeStubAdapter = (input: {
  readonly driver: string;
  readonly instanceId?: string;
  readonly supportsIsolatedReadOnly?: true;
  readonly onOpenSession?: (openInput: ProviderAdapter.ProviderAdapterV2OpenSessionInput) => void;
  readonly replyText?: string;
  readonly hangUntilInterrupted?: boolean;
  readonly onStartTurn?: () => Effect.Effect<void>;
}): ProviderAdapter.ProviderAdapterV2["Service"] => {
  const driver = ProviderDriverKind.make(input.driver);
  const instanceId = ProviderInstanceId.make(input.instanceId ?? input.driver);
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    ...(input.supportsIsolatedReadOnly === true ? { supportsIsolatedReadOnly: true } : {}),
    getCapabilities: () => Effect.die("unused in isolated port test"),
    planSelectionTransition: () => Effect.die("unused in isolated port test"),
    openSession: (openInput) =>
      Effect.gen(function* () {
        input.onOpenSession?.(openInput);
        const now = yield* DateTime.now;
        const eventsQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const providerSession = {
          id: openInput.providerSessionId,
          providerInstanceId: instanceId,
          driver,
          status: "ready",
          cwd: openInput.runtimePolicy.cwd ?? "/tmp",
          model: openInput.modelSelection.model,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        } as unknown as OrchestrationV2ProviderSession;
        const providerThread = {
          id: ProviderThreadId.make(`pt:${openInput.providerSessionId}`),
          threadId: openInput.threadId,
          providerSessionId: openInput.providerSessionId,
          providerInstanceId: instanceId,
          driver,
          nativeThreadId: `native:${openInput.providerSessionId}`,
          status: "ready",
          createdAt: now,
          updatedAt: now,
        } as unknown as OrchestrationV2ProviderThread;
        return {
          instanceId,
          driver,
          providerSessionId: openInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(eventsQueue),
          ensureThread: () => Effect.succeed(providerThread),
          resumeThread: () => Effect.succeed(providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (input.onStartTurn !== undefined) {
                yield* input.onStartTurn();
              }
              if (input.hangUntilInterrupted === true) return;
              const ts = yield* DateTime.now;
              yield* Queue.offer(eventsQueue, {
                type: "message.updated",
                driver,
                message: {
                  id: MessageId.make(`reply:${turnInput.runId}`),
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: turnInput.rootNodeId,
                  role: "assistant",
                  text: input.replyText ?? '{"kind":"conclude","summary":"ok"}',
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: ts,
                  updatedAt: ts,
                },
              });
              yield* Queue.offer(eventsQueue, {
                type: "turn.terminal",
                driver,
                providerThreadId: providerThread.id,
                providerTurnId: ProviderTurnId.make(`turn:${turnInput.runId}`),
                runOrdinal: PositiveInt.make(1),
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
};

const makeRequest = (overrides?: Partial<IsolatedTurnRequest>): IsolatedTurnRequest => ({
  roomId: RoomId.make("room-iso-1"),
  roundId: "round-iso-1",
  turnId: "turn-iso-1",
  attemptKey: "rr:round-iso-1:0:moderator_decision:rmi:mod:1",
  instanceId: RoomMemberInstanceId.make("rmi:mod"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  },
  prompt: "Decide next speaker.",
  policy: {
    mode: "reply_only",
    mcpAllowed: false,
    allowedReadRoots: [],
  },
  mountedReadRoots: [],
  ...overrides,
});

describe("IsolatedTurnSessionPort fail-closed admission (GE-05 / GE-07)", () => {
  it.effect("rejects invalid policy configurations before adapter lookup or openSession", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-iso-policy-"));
      const mountedDir = NodePath.join(tempDir, "mounted");
      const subDir = NodePath.join(mountedDir, "sub");
      const outsideDir = NodePath.join(tempDir, "outside");
      const symlinkEscape = NodePath.join(mountedDir, "escape-link");
      NodeFS.mkdirSync(subDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      NodeFS.symlinkSync(outsideDir, symlinkEscape);

      try {
        let openSessionCalls = 0;
        const claudeAdapter = makeStubAdapter({
          driver: "claudeAgent",
          supportsIsolatedReadOnly: true,
          onOpenSession: () => {
            openSessionCalls += 1;
          },
        });
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(ProviderAdapterRegistry.layerFromAdapters([claudeAdapter])),
        );
        const port = yield* makeIsolatedTurnSessionPort(registry);

        const isPolicyError = Schema.is(IsolatedSessionPolicyError);
        // 1. mcpAllowed !== false
        const mcpTrueExit = yield* Effect.exit(
          port.runIsolatedTurn(
            makeRequest({
              policy: {
                mode: "reply_only",
                mcpAllowed: true as unknown as false,
                allowedReadRoots: [],
              },
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(mcpTrueExit));
        if (Exit.isFailure(mcpTrueExit) && mcpTrueExit.cause.reasons[0]?._tag === "Fail") {
          const err = mcpTrueExit.cause.reasons[0].error;
          assert.isTrue(isPolicyError(err));
          if (isPolicyError(err)) assert.strictEqual(err.reason, "mcp_allowed_not_false");
        }

        // 2. reply_only with non-empty allowedReadRoots
        const replyWithRootsExit = yield* Effect.exit(
          port.runIsolatedTurn(
            makeRequest({
              policy: {
                mode: "reply_only",
                mcpAllowed: false,
                allowedReadRoots: [mountedDir],
              },
              mountedReadRoots: [mountedDir],
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(replyWithRootsExit));
        if (
          Exit.isFailure(replyWithRootsExit) &&
          replyWithRootsExit.cause.reasons[0]?._tag === "Fail"
        ) {
          const err = replyWithRootsExit.cause.reasons[0].error;
          assert.isTrue(isPolicyError(err));
          if (isPolicyError(err)) assert.strictEqual(err.reason, "reply_only_roots_not_empty");
        }

        // 3. read_only_scoped with empty allowedReadRoots
        const scopedEmptyExit = yield* Effect.exit(
          port.runIsolatedTurn(
            makeRequest({
              policy: {
                mode: "read_only_scoped",
                mcpAllowed: false,
                allowedReadRoots: [],
              },
              mountedReadRoots: [mountedDir],
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(scopedEmptyExit));
        if (Exit.isFailure(scopedEmptyExit) && scopedEmptyExit.cause.reasons[0]?._tag === "Fail") {
          const err = scopedEmptyExit.cause.reasons[0].error;
          assert.isTrue(isPolicyError(err));
          if (isPolicyError(err)) assert.strictEqual(err.reason, "read_only_scoped_roots_empty");
        }

        // 4. Relative path, UNC path, missing path, outside mounted root, symlink escape
        for (const [label, rootPath, expectedReason] of [
          ["relative", "relative/subdir", "invalid_root_path"],
          ["unc", "\\\\fileserver\\share\\repo", "invalid_root_path"],
          ["missing", NodePath.join(mountedDir, "does-not-exist"), "invalid_root_path"],
          ["outside", outsideDir, "root_outside_mounted_roots"],
          ["symlink escape", symlinkEscape, "root_outside_mounted_roots"],
        ] as const) {
          const exit = yield* Effect.exit(
            port.runIsolatedTurn(
              makeRequest({
                policy: {
                  mode: "read_only_scoped",
                  mcpAllowed: false,
                  allowedReadRoots: [rootPath],
                },
                mountedReadRoots: [mountedDir],
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(exit), `expected failure for ${label}`);
          if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
            const err = exit.cause.reasons[0].error;
            assert.isTrue(isPolicyError(err), label);
            if (isPolicyError(err)) assert.strictEqual(err.reason, expectedReason, label);
          }
        }

        assert.strictEqual(
          openSessionCalls,
          0,
          "openSession must never be called when policy validation fails",
        );

        // 5. Valid read_only_scoped subdirectory inside mountedDir succeeds and passes canonical root.
        let receivedPolicy: IsolatedReadOnlyPolicy | undefined;
        const port2 = yield* makeIsolatedTurnSessionPort(
          yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
            Effect.provide(
              ProviderAdapterRegistry.layerFromAdapters([
                makeStubAdapter({
                  driver: "claudeAgent",
                  supportsIsolatedReadOnly: true,
                  onOpenSession: (openInput) => {
                    receivedPolicy = openInput.isolatedReadOnly;
                  },
                }),
              ]),
            ),
          ),
        );
        const result = yield* port2.runIsolatedTurn(
          makeRequest({
            policy: {
              mode: "read_only_scoped",
              mcpAllowed: false,
              allowedReadRoots: [subDir],
            },
            mountedReadRoots: [mountedDir],
          }),
        );
        assert.strictEqual(result.text, '{"kind":"conclude","summary":"ok"}');
        assert.deepStrictEqual(receivedPolicy, {
          mode: "read_only_scoped",
          mcpAllowed: false,
          allowedReadRoots: [NodeFS.realpathSync(subDir)],
        });
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "rejects every non-certified built-in and unknown driver with IsolatedSessionUnsupportedDriverError before openSession/spawn",
    () =>
      Effect.gen(function* () {
        const uncertifiedDrivers = [
          "codex",
          "cursor",
          "grok",
          "opencode",
          "muse",
          "pi",
          "n9-harness",
          "n9",
          "fx",
          "kiro",
          "antigravity",
          "acpRegistry",
          "unknown-custom-driver",
        ] as const;

        let openSessionCalls = 0;
        const adapters = [
          ...uncertifiedDrivers.map((driver) =>
            makeStubAdapter({
              driver,
              // Even if an uncertified driver falsely sets supportsIsolatedReadOnly, allowlist still blocks it.
              ...(driver === "codex" ? { supportsIsolatedReadOnly: true as const } : {}),
              onOpenSession: () => {
                openSessionCalls += 1;
              },
            }),
          ),
          // A claudeAgent adapter lacking supportsIsolatedReadOnly certification must also fail closed.
          makeStubAdapter({
            driver: "claudeAgent",
            instanceId: "claude-uncertified",
            onOpenSession: () => {
              openSessionCalls += 1;
            },
          }),
        ];

        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(ProviderAdapterRegistry.layerFromAdapters(adapters)),
        );
        const port = yield* makeIsolatedTurnSessionPort(registry);

        for (const driver of [...uncertifiedDrivers, "claude-uncertified"]) {
          const exit = yield* Effect.exit(
            port.runIsolatedTurn(
              makeRequest({
                modelSelection: {
                  instanceId: ProviderInstanceId.make(driver),
                  model: "any-model",
                },
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(exit), `driver ${driver} must be rejected`);
          if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
            const err = exit.cause.reasons[0].error;
            assert.instanceOf(err, IsolatedSessionUnsupportedDriverError, driver);
          }
        }

        assert.strictEqual(
          openSessionCalls,
          0,
          "openSession must NEVER be called for any non-certified driver",
        );
      }),
  );

  it.effect(
    "stopSessionsForRoom interrupts in-flight isolated sessions and returns their session ids",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const adapter = makeStubAdapter({
          driver: "claudeAgent",
          supportsIsolatedReadOnly: true,
          hangUntilInterrupted: true,
          onStartTurn: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
        });
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(ProviderAdapterRegistry.layerFromAdapters([adapter])),
        );
        const port = yield* makeIsolatedTurnSessionPort(registry);
        const roomId = RoomId.make("room-iso-stop");
        const req = makeRequest({
          roomId,
          attemptKey: "rr:rnd-stop:0:moderator_decision:rmi:mod:1",
        });

        const turnFiber = yield* Effect.forkChild(port.runIsolatedTurn(req));
        yield* Deferred.await(started);

        const stopped = yield* port.stopSessionsForRoom(roomId);
        assert.deepStrictEqual(stopped, [
          ProviderSessionId.make("isolated:rr:rnd-stop:0:moderator_decision:rmi:mod:1"),
        ]);
        const exit = yield* Fiber.await(turnFiber);
        assert.isTrue(Exit.isFailure(exit));
      }),
  );
});
