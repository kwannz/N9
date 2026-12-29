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
  IsolatedSessionInterruptedError,
  IsolatedSessionPolicyError,
  IsolatedSessionUnsupportedDriverError,
  type IsolatedTurnRequest,
  evaluateIsolatedReadOnlyToolUse,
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
    "admits certified codex adapters for reply_only and fails closed for read_only_scoped before openSession",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-iso-codex-"));
        const mountedDir = NodePath.join(tempDir, "mounted");
        const subDir = NodePath.join(mountedDir, "sub");
        NodeFS.mkdirSync(subDir, { recursive: true });
        try {
          const seenPolicies: Array<IsolatedReadOnlyPolicy | undefined> = [];
          const codexAdapter = makeStubAdapter({
            driver: "codex",
            supportsIsolatedReadOnly: true,
            replyText: '{"kind":"next_speaker","instanceId":"rmi:worker"}',
            onOpenSession: (openInput) => {
              seenPolicies.push(openInput.isolatedReadOnly);
            },
          });
          const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
            Effect.provide(ProviderAdapterRegistry.layerFromAdapters([codexAdapter])),
          );
          const port = yield* makeIsolatedTurnSessionPort(registry);

          const replyResult = yield* port.runIsolatedTurn(
            makeRequest({
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
              policy: {
                mode: "reply_only",
                mcpAllowed: false,
                allowedReadRoots: [],
              },
              mountedReadRoots: [],
            }),
          );
          assert.strictEqual(replyResult.text, '{"kind":"next_speaker","instanceId":"rmi:worker"}');

          const scopedExit = yield* Effect.exit(
            port.runIsolatedTurn(
              makeRequest({
                attemptKey: "rr:round-iso-codex:1:moderator_decision:rmi:mod:1",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                policy: {
                  mode: "read_only_scoped",
                  mcpAllowed: false,
                  allowedReadRoots: [subDir],
                },
                mountedReadRoots: [mountedDir],
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(scopedExit));
          if (Exit.isFailure(scopedExit) && scopedExit.cause.reasons[0]?._tag === "Fail") {
            const err = scopedExit.cause.reasons[0].error;
            const isUnsupportedDriver = Schema.is(IsolatedSessionUnsupportedDriverError);
            assert.isTrue(isUnsupportedDriver(err));
            if (isUnsupportedDriver(err)) {
              assert.include(err.detail, "reply_only");
            }
          }
          assert.deepStrictEqual(seenPolicies, [
            {
              mode: "reply_only",
              mcpAllowed: false,
              allowedReadRoots: [],
            },
          ]);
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
              ...(driver === "cursor" ? { supportsIsolatedReadOnly: true as const } : {}),
              onOpenSession: () => {
                openSessionCalls += 1;
              },
            }),
          ),
          // Certified drivers lacking supportsIsolatedReadOnly certification must also fail closed.
          makeStubAdapter({
            driver: "claudeAgent",
            instanceId: "claude-uncertified",
            onOpenSession: () => {
              openSessionCalls += 1;
            },
          }),
          makeStubAdapter({
            driver: "codex",
            instanceId: "codex-uncertified",
            onOpenSession: () => {
              openSessionCalls += 1;
            },
          }),
        ];

        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(ProviderAdapterRegistry.layerFromAdapters(adapters)),
        );
        const port = yield* makeIsolatedTurnSessionPort(registry);

        for (const driver of [...uncertifiedDrivers, "claude-uncertified", "codex-uncertified"]) {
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
            const isUnsupportedDriver = Schema.is(IsolatedSessionUnsupportedDriverError);
            assert.isTrue(isUnsupportedDriver(err), driver);
            if (isUnsupportedDriver(err)) {
              assert.include(err.detail, "claudeAgent");
              assert.include(err.detail, "codex");
            }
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
        // Must surface as a typed IsolatedSessionInterruptedError failure, NOT an uncaught fiber Interrupt.
        if (Exit.isFailure(exit)) {
          assert.strictEqual(exit.cause.reasons[0]?._tag, "Fail");
          if (exit.cause.reasons[0]?._tag === "Fail") {
            assert.instanceOf(exit.cause.reasons[0].error, IsolatedSessionInterruptedError);
          }
        }
      }),
  );

  it.effect(
    "evaluateIsolatedReadOnlyToolUse blocks whitespace-padded, null-byte, tilde, drive-relative, Grep.glob, missing-cwd, and in-root escaping symlink inputs",
    () =>
      Effect.sync(() => {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-iso-tool-gate-"));
        const rootDir = NodePath.join(tempDir, "root");
        const cleanDir = NodePath.join(rootDir, "clean");
        const outsideDir = NodePath.join(tempDir, "outside");
        const fileInClean = NodePath.join(cleanDir, "readme.md");
        const escapeLink = NodePath.join(rootDir, "link-out");
        NodeFS.mkdirSync(cleanDir, { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.writeFileSync(fileInClean, "hello");
        NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "top-secret");
        NodeFS.symlinkSync(outsideDir, escapeLink);

        try {
          const canonicalRoot = NodeFS.realpathSync(rootDir);
          const canonicalClean = NodeFS.realpathSync(cleanDir);
          const policy: IsolatedReadOnlyPolicy = {
            mode: "read_only_scoped",
            mcpAllowed: false,
            allowedReadRoots: [canonicalRoot],
          };

          // Valid calls
          assert.isTrue(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Read",
              toolInput: { file_path: fileInClean },
              cwd: canonicalClean,
            }).allowed,
          );
          assert.isTrue(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Glob",
              toolInput: { pattern: "**/*.md" },
              cwd: canonicalClean,
            }).allowed,
          );
          assert.isTrue(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Grep",
              toolInput: { pattern: "hello", glob: "*.md" },
              cwd: canonicalClean,
            }).allowed,
          );

          // Denied calls: leading/trailing whitespace, null byte, tilde, Windows drive-relative,
          // Read missing file_path, omitted path with null/outside cwd, unsafe Grep.glob,
          // unsafe Glob.pattern, and in-root escaping symlink directory traversal.
          const deniedCases: ReadonlyArray<
            readonly [string, string, Record<string, unknown>, string | null]
          > = [
            ["trailing space", "Read", { file_path: `${fileInClean} ` }, canonicalClean],
            ["leading space", "Read", { file_path: ` ${fileInClean}` }, canonicalClean],
            ["null byte", "Read", { file_path: `${fileInClean}\0` }, canonicalClean],
            ["tilde home", "Read", { file_path: "~/.ssh/id_rsa" }, canonicalClean],
            ["bare tilde", "Read", { file_path: "~" }, canonicalClean],
            ["windows drive-relative", "Read", { file_path: "C:secret.txt" }, canonicalClean],
            ["Read only path field", "Read", { path: fileInClean }, canonicalClean],
            ["Glob omitted path null cwd", "Glob", { pattern: "*.md" }, null],
            ["Glob omitted path outside cwd", "Glob", { pattern: "*.md" }, outsideDir],
            ["Grep omitted path null cwd", "Grep", { pattern: "hello" }, null],
            ["Grep omitted path outside cwd", "Grep", { pattern: "hello" }, outsideDir],
            [
              "Grep.glob traversal",
              "Grep",
              { path: cleanDir, pattern: "x", glob: "../outside/*" },
              canonicalClean,
            ],
            [
              "Grep.glob tilde",
              "Grep",
              { path: cleanDir, pattern: "x", glob: "~/.ssh/*" },
              canonicalClean,
            ],
            [
              "Grep.glob absolute",
              "Grep",
              { path: cleanDir, pattern: "x", glob: "/etc/*" },
              canonicalClean,
            ],
            [
              "Grep.glob drive prefix",
              "Grep",
              { path: cleanDir, pattern: "x", glob: "C:foo" },
              canonicalClean,
            ],
            ["Glob.pattern tilde", "Glob", { path: cleanDir, pattern: "~/*" }, canonicalClean],
            [
              "Glob.pattern drive prefix",
              "Glob",
              { path: cleanDir, pattern: "C:*.md" },
              canonicalClean,
            ],
            [
              "Glob in-root escaping symlink",
              "Glob",
              { path: rootDir, pattern: "**/*" },
              canonicalRoot,
            ],
            [
              "Grep in-root escaping symlink",
              "Grep",
              { path: rootDir, pattern: "secret" },
              canonicalRoot,
            ],
          ];
          for (const [label, toolName, toolInput, cwd] of deniedCases) {
            const verdict = evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName,
              toolInput,
              cwd,
            });
            assert.isFalse(verdict.allowed, `expected deny for ${label}`);
          }
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "fences raced launches via expectedStopEpoch before openSession and cleans up child sessions on caller interruption",
    () =>
      Effect.gen(function* () {
        let openSessionCalls = 0;
        const openedDeferred = yield* Deferred.make<void>();
        const cleanedUpDeferred = yield* Deferred.make<void>();

        const adapter = ProviderAdapter.ProviderAdapterV2.of({
          ...makeStubAdapter({
            driver: "claudeAgent",
            supportsIsolatedReadOnly: true,
            hangUntilInterrupted: true,
          }),
          openSession: (openInput) =>
            Effect.gen(function* () {
              openSessionCalls += 1;
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(cleanedUpDeferred, undefined).pipe(Effect.ignore),
              );
              yield* Deferred.succeed(openedDeferred, undefined);
              const stub = makeStubAdapter({
                driver: "claudeAgent",
                supportsIsolatedReadOnly: true,
                hangUntilInterrupted: true,
              });
              return yield* stub.openSession(openInput);
            }),
        });

        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(ProviderAdapterRegistry.layerFromAdapters([adapter])),
        );
        const port = yield* makeIsolatedTurnSessionPort(registry);
        const roomId = RoomId.make("room-iso-epoch");

        // 1. Capture stopEpoch, advance it via stopSessionsForRoom, then attempt launch with stale epoch.
        const staleEpoch = yield* port.getRoomStopEpoch!(roomId);
        yield* port.stopSessionsForRoom(roomId);
        const fencedExit = yield* Effect.exit(
          port.runIsolatedTurn(
            makeRequest({
              roomId,
              attemptKey: "rr:rnd-epoch:0:moderator_decision:rmi:mod:1",
              expectedStopEpoch: staleEpoch,
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(fencedExit));
        if (Exit.isFailure(fencedExit) && fencedExit.cause.reasons[0]?._tag === "Fail") {
          assert.instanceOf(fencedExit.cause.reasons[0].error, IsolatedSessionInterruptedError);
        }
        assert.strictEqual(
          openSessionCalls,
          0,
          "stale stopEpoch must block launch before openSession",
        );

        // 2. External caller interruption MUST interrupt the child fiber and run openSession finalizer (no orphan!).
        const freshEpoch = yield* port.getRoomStopEpoch!(roomId);
        const callerFiber = yield* Effect.forkChild(
          port.runIsolatedTurn(
            makeRequest({
              roomId,
              attemptKey: "rr:rnd-orphan:0:moderator_decision:rmi:mod:1",
              expectedStopEpoch: freshEpoch,
            }),
          ),
        );
        yield* Deferred.await(openedDeferred);
        yield* Fiber.interrupt(callerFiber);
        yield* Deferred.await(cleanedUpDeferred);
        assert.strictEqual(openSessionCalls, 1);
      }),
  );

  it.effect(
    "blocks POSIX Windows-style paths, glob brace/comma/character-class escapes, indirect in-root symlink escapes, and fail-closed directory scan limits",
    () =>
      Effect.sync(() => {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-iso-r3-gate-"));
        const rootDir = NodePath.join(tempDir, "root");
        const cleanDir = NodePath.join(rootDir, "clean");
        const targetDir = NodePath.join(rootDir, "target");
        const outsideDir = NodePath.join(tempDir, "outside");
        const indirectRoot = NodePath.join(rootDir, "indirect");
        const deepRoot = NodePath.join(rootDir, "deep");
        const wideRoot = NodePath.join(rootDir, "wide");

        NodeFS.mkdirSync(cleanDir, { recursive: true });
        NodeFS.mkdirSync(targetDir, { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.mkdirSync(indirectRoot, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(cleanDir, "ok.md"), "ok");
        NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "top-secret");

        // Indirect symlink chain: root/indirect/link -> root/target, and root/target/escape -> outside
        NodeFS.symlinkSync(outsideDir, NodePath.join(targetDir, "escape"));
        NodeFS.symlinkSync(targetDir, NodePath.join(indirectRoot, "link"));

        // Depth > 8 directory tree (fail-closed)
        let nested = deepRoot;
        for (let depth = 0; depth <= 9; depth += 1) {
          nested = NodePath.join(nested, `d${depth}`);
        }
        NodeFS.mkdirSync(nested, { recursive: true });

        // Entries > 4096 directory (fail-closed)
        NodeFS.mkdirSync(wideRoot, { recursive: true });
        for (let index = 0; index < 4097; index += 1) {
          NodeFS.writeFileSync(NodePath.join(wideRoot, `f${index}`), "");
        }

        try {
          const canonicalRoot = NodeFS.realpathSync(rootDir);
          const canonicalClean = NodeFS.realpathSync(cleanDir);
          const policy: IsolatedReadOnlyPolicy = {
            mode: "read_only_scoped",
            mcpAllowed: false,
            allowedReadRoots: [canonicalRoot],
          };

          // 1. On POSIX, reject Windows-style paths (leading backslash / drive prefix) for Read, Glob, Grep.
          if (NodePath.sep !== "\\") {
            const windowsPaths = ["\\escape", "C:/secret.txt"] as const;
            for (const badPath of windowsPaths) {
              assert.isFalse(
                evaluateIsolatedReadOnlyToolUse({
                  policy,
                  toolName: "Read",
                  toolInput: { file_path: badPath },
                  cwd: canonicalClean,
                }).allowed,
                `Read must deny POSIX Windows-style path ${badPath}`,
              );
              assert.isFalse(
                evaluateIsolatedReadOnlyToolUse({
                  policy,
                  toolName: "Glob",
                  toolInput: { path: badPath, pattern: "*.md" },
                  cwd: canonicalClean,
                }).allowed,
                `Glob must deny POSIX Windows-style path ${badPath}`,
              );
              assert.isFalse(
                evaluateIsolatedReadOnlyToolUse({
                  policy,
                  toolName: "Grep",
                  toolInput: { path: badPath, pattern: "ok" },
                  cwd: canonicalClean,
                }).allowed,
                `Grep must deny POSIX Windows-style path ${badPath}`,
              );
            }
          }

          // 2. Reject brace expansion, multi-pattern comma lists, and character-class dot traversal in Glob.pattern and Grep.glob.
          const unsafeGlobs = [
            "{../outside/*,a}",
            "{a,../outside/*}",
            "{/etc/passwd,a}",
            "{~/.ssh/*,a}",
            "{C:/Windows/*,a}",
            ".[.]/secret.txt",
            "*.md,../secret",
          ] as const;
          for (const expr of unsafeGlobs) {
            assert.isFalse(
              evaluateIsolatedReadOnlyToolUse({
                policy,
                toolName: "Glob",
                toolInput: { path: cleanDir, pattern: expr },
                cwd: canonicalClean,
              }).allowed,
              `Glob.pattern must deny ${expr}`,
            );
            assert.isFalse(
              evaluateIsolatedReadOnlyToolUse({
                policy,
                toolName: "Grep",
                toolInput: { path: cleanDir, pattern: "secret", glob: expr },
                cwd: canonicalClean,
              }).allowed,
              `Grep.glob must deny ${expr}`,
            );
          }

          // 3. Indirect in-root symlink (indirect/link -> root/target -> escape -> outside) MUST be blocked.
          assert.isFalse(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Glob",
              toolInput: { path: indirectRoot, pattern: "**/*" },
              cwd: canonicalClean,
            }).allowed,
            "Glob must block indirect in-root symlink leading to escaping symlink",
          );
          assert.isFalse(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Grep",
              toolInput: { path: indirectRoot, pattern: "secret" },
              cwd: canonicalClean,
            }).allowed,
            "Grep must block indirect in-root symlink leading to escaping symlink",
          );

          // 4. Directory scan exceeding depth (>8) or entry count (>4096) MUST fail closed.
          assert.isFalse(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Glob",
              toolInput: { path: deepRoot, pattern: "**/*" },
              cwd: canonicalClean,
            }).allowed,
            "Glob must fail closed when directory depth exceeds MAX_SYMLINK_SCAN_DEPTH",
          );
          assert.isFalse(
            evaluateIsolatedReadOnlyToolUse({
              policy,
              toolName: "Grep",
              toolInput: { path: wideRoot, pattern: "x" },
              cwd: canonicalClean,
            }).allowed,
            "Grep must fail closed when directory entries exceed MAX_SYMLINK_SCAN_ENTRIES",
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "stopSessionsForRoom batch-interrupts multiple concurrent in-flight sessions in the same room without stranding handles",
    () =>
      Effect.gen(function* () {
        const started1 = yield* Deferred.make<void>();
        const started2 = yield* Deferred.make<void>();
        const started3 = yield* Deferred.make<void>();
        let startedCount = 0;

        const adapter = makeStubAdapter({
          driver: "claudeAgent",
          supportsIsolatedReadOnly: true,
          hangUntilInterrupted: true,
          onStartTurn: () =>
            Effect.gen(function* () {
              startedCount += 1;
              if (startedCount === 1) yield* Deferred.succeed(started1, undefined);
              if (startedCount === 2) yield* Deferred.succeed(started2, undefined);
              if (startedCount === 3) yield* Deferred.succeed(started3, undefined);
            }),
        });
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(ProviderAdapterRegistry.layerFromAdapters([adapter])),
        );
        const port = yield* makeIsolatedTurnSessionPort(registry);
        const roomId = RoomId.make("room-iso-batch-stop");

        const keys = [
          "rr:rnd-batch:0:moderator_decision:rmi:mod:1",
          "rr:rnd-batch:1:moderator_decision:rmi:mod:1",
          "rr:rnd-batch:2:moderator_decision:rmi:mod:1",
        ] as const;
        const fibers = yield* Effect.forEach(keys, (attemptKey) =>
          Effect.forkChild(port.runIsolatedTurn(makeRequest({ roomId, attemptKey }))),
        );

        yield* Deferred.await(started1);
        yield* Deferred.await(started2);
        yield* Deferred.await(started3);

        const stopped = yield* port.stopSessionsForRoom(roomId);
        assert.strictEqual(stopped.length, 3);
        for (const attemptKey of keys) {
          assert.include(stopped, ProviderSessionId.make(`isolated:${attemptKey}`));
        }

        for (const fiber of fibers) {
          const exit = yield* Fiber.await(fiber);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
            assert.instanceOf(exit.cause.reasons[0].error, IsolatedSessionInterruptedError);
          }
        }

        // Subsequent stop finds zero remaining handles.
        assert.deepStrictEqual(yield* port.stopSessionsForRoom(roomId), []);
      }),
  );
});
