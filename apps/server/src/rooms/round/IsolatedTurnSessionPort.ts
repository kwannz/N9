// 职责：为 Wave 1 group-engine 提供启动期强制的只读/无 MCP 隔离会话端口与 fail-closed 准入校验。
// 边界：位于 ProviderAdapterRegistryV2 之上，在 openSession/spawn/MCP 签发之前拒绝非法策略或未认证驱动；复用 ThreadAccessPolicyPort 路径包含校验。
// 不变量：仅允许显式认证驱动（当前仅 claudeAgent 且 supportsIsolatedReadOnly === true）启动隔离会话；mcpAllowed 必须为字面量 false；越界/UNC/symlink 路径一律拒绝。
// oxlint-disable effecttsgo/node-builtin-import -- Pure absolute path & containment validation before adapter launch.
import * as NodePath from "node:path";

import {
  type IsolatedReadOnlyPolicy,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  type RoomId,
  type RoomMemberInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@n9tools/contracts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  READ_ONLY_SANDBOX_POLICY,
  canonicalizeExistingLocalPath,
  isRealPathWithinRoot,
  isUncOrNetworkPath,
  joinPhysical,
} from "../access/ThreadAccessPolicyPort.ts";

const ISOLATED_READ_ONLY_ALLOWED_TOOLS = ["Read", "Glob", "Grep"] as const;

const CERTIFIED_ISOLATED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("claudeAgent"),
]);

export type IsolatedSessionPolicyFailureReason =
  | "mcp_allowed_not_false"
  | "reply_only_roots_not_empty"
  | "read_only_scoped_roots_empty"
  | "invalid_root_path"
  | "root_outside_mounted_roots";

export class IsolatedSessionPolicyError extends Schema.TaggedError<IsolatedSessionPolicyError>()(
  "IsolatedSessionPolicyError",
  {
    reason: Schema.Literals([
      "mcp_allowed_not_false",
      "reply_only_roots_not_empty",
      "read_only_scoped_roots_empty",
      "invalid_root_path",
      "root_outside_mounted_roots",
    ]),
    detail: Schema.String,
    rootPath: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class IsolatedSessionUnsupportedDriverError extends Schema.TaggedError<IsolatedSessionUnsupportedDriverError>()(
  "IsolatedSessionUnsupportedDriverError",
  {
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class IsolatedSessionExecutionError extends Schema.TaggedError<IsolatedSessionExecutionError>()(
  "IsolatedSessionExecutionError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type IsolatedTurnSessionError =
  | IsolatedSessionPolicyError
  | IsolatedSessionUnsupportedDriverError
  | IsolatedSessionExecutionError;

const isWindowsDriveRelativeOrAbsolute = (value: string): boolean =>
  /^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith("/") || value.startsWith("\\");

const isAbsoluteLocalPath = (value: string): boolean =>
  NodePath.isAbsolute(value) || isWindowsDriveRelativeOrAbsolute(value);

const canonicalizeAllowedRootsOnly = (
  roots: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly canonicalRoots: ReadonlyArray<string> }
  | { readonly ok: false; readonly rootPath: string; readonly detail: string } => {
  const canonicalRoots: Array<string> = [];
  const seen = new Set<string>();
  for (const rawRoot of roots) {
    if (typeof rawRoot !== "string" || rawRoot.trim().length === 0) {
      return {
        ok: false,
        rootPath: String(rawRoot),
        detail: "Isolated read-only root must be a non-empty local path.",
      };
    }
    if (isUncOrNetworkPath(rawRoot)) {
      return {
        ok: false,
        rootPath: rawRoot,
        detail: `Isolated read-only root cannot be a UNC or network path: ${rawRoot}`,
      };
    }
    if (!isAbsoluteLocalPath(rawRoot)) {
      return {
        ok: false,
        rootPath: rawRoot,
        detail: `Isolated read-only root must be an absolute path: ${rawRoot}`,
      };
    }
    const canonical = canonicalizeExistingLocalPath(rawRoot);
    if (canonical === null) {
      return {
        ok: false,
        rootPath: rawRoot,
        detail: `Isolated read-only root could not be canonicalized to an existing local path: ${rawRoot}`,
      };
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      canonicalRoots.push(canonical);
    }
  }
  return { ok: true, canonicalRoots };
};

/**
 * Validates and canonicalizes an `IsolatedReadOnlyPolicy` before adapter launch.
 * Fails closed on any MCP enablement, mode/root mismatch, non-absolute/UNC/missing path,
 * or root outside the room's currently mounted read roots.
 */
export const validateIsolatedReadOnlyPolicy = (input: {
  readonly policy: IsolatedReadOnlyPolicy;
  readonly mountedReadRoots?: ReadonlyArray<string>;
  readonly requireMountedRootContainment?: boolean;
}): Effect.Effect<IsolatedReadOnlyPolicy, IsolatedSessionPolicyError> =>
  Effect.suspend<IsolatedReadOnlyPolicy, IsolatedSessionPolicyError, never>(() => {
    const policy = input.policy as {
      readonly mode?: unknown;
      readonly mcpAllowed?: unknown;
      readonly allowedReadRoots?: unknown;
    };
    if (policy.mcpAllowed !== false) {
      return Effect.fail(
        new IsolatedSessionPolicyError({
          reason: "mcp_allowed_not_false",
          detail: "Isolated sessions require literal mcpAllowed: false.",
        }),
      );
    }
    if (policy.mode !== "reply_only" && policy.mode !== "read_only_scoped") {
      return Effect.fail(
        new IsolatedSessionPolicyError({
          reason: "invalid_root_path",
          detail: `Unsupported isolated policy mode: ${String(policy.mode)}.`,
        }),
      );
    }
    if (!Array.isArray(policy.allowedReadRoots)) {
      return Effect.fail(
        new IsolatedSessionPolicyError({
          reason: "invalid_root_path",
          detail: "Isolated policy allowedReadRoots must be an array.",
        }),
      );
    }
    const rawRoots = policy.allowedReadRoots as ReadonlyArray<string>;
    if (policy.mode === "reply_only") {
      if (rawRoots.length > 0) {
        return Effect.fail(
          new IsolatedSessionPolicyError({
            reason: "reply_only_roots_not_empty",
            detail: "Isolated reply_only sessions must specify an empty allowedReadRoots list.",
            rootPath: rawRoots[0],
          }),
        );
      }
      return Effect.succeed({
        mode: "reply_only",
        mcpAllowed: false,
        allowedReadRoots: [],
      } satisfies IsolatedReadOnlyPolicy);
    }

    if (rawRoots.length === 0) {
      return Effect.fail(
        new IsolatedSessionPolicyError({
          reason: "read_only_scoped_roots_empty",
          detail: "Isolated read_only_scoped sessions require at least one allowedReadRoots entry.",
        }),
      );
    }

    const canonicalized = canonicalizeAllowedRootsOnly(rawRoots);
    if (!canonicalized.ok) {
      return Effect.fail(
        new IsolatedSessionPolicyError({
          reason: "invalid_root_path",
          detail: canonicalized.detail,
          rootPath: canonicalized.rootPath,
        }),
      );
    }

    const enforceMounted = input.requireMountedRootContainment !== false;
    if (enforceMounted) {
      const mountedCanonical: Array<string> = [];
      for (const mounted of input.mountedReadRoots ?? []) {
        if (
          typeof mounted !== "string" ||
          mounted.trim().length === 0 ||
          isUncOrNetworkPath(mounted) ||
          !isAbsoluteLocalPath(mounted)
        ) {
          continue;
        }
        const resolved = canonicalizeExistingLocalPath(mounted);
        if (resolved !== null) mountedCanonical.push(resolved);
      }

      for (const rawRoot of rawRoots) {
        const canonical = canonicalizeExistingLocalPath(rawRoot);
        const withinMounted =
          canonical !== null &&
          mountedCanonical.some(
            (mountedRoot) =>
              isRealPathWithinRoot(rawRoot, mountedRoot) &&
              isRealPathWithinRoot(canonical, mountedRoot),
          );
        if (!withinMounted) {
          return Effect.fail(
            new IsolatedSessionPolicyError({
              reason: "root_outside_mounted_roots",
              detail: `Isolated read root ${rawRoot} is outside the room's mounted read roots.`,
              rootPath: rawRoot,
            }),
          );
        }
      }
    }

    return Effect.succeed({
      mode: "read_only_scoped",
      mcpAllowed: false,
      allowedReadRoots: [...canonicalized.canonicalRoots],
    } satisfies IsolatedReadOnlyPolicy);
  });

/**
 * Enforces the strict certified driver allowlist BEFORE `openSession`/spawn.
 * Every non-certified driver fails closed with `IsolatedSessionUnsupportedDriverError`.
 */
const assertDriverSupportsIsolatedSession = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly supportsIsolatedReadOnly?: boolean | undefined;
}): Effect.Effect<void, IsolatedSessionUnsupportedDriverError> =>
  CERTIFIED_ISOLATED_DRIVERS.has(input.driver) && input.supportsIsolatedReadOnly === true
    ? Effect.void
    : Effect.fail(
        new IsolatedSessionUnsupportedDriverError({
          driver: input.driver,
          instanceId: input.instanceId,
          detail: `Provider driver '${input.driver}' (instance '${input.instanceId}') is not certified for launch-enforced isolated read-only sessions.`,
        }),
      );

const hasTraversalSegment = (pattern: string): boolean =>
  pattern.split(/[\\/]+/u).some((segment) => segment === "..");

const extractIsolatedToolPath = (
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
): string | null => {
  const candidates =
    toolName === "Read"
      ? [toolInput.file_path, toolInput.path]
      : [toolInput.path, toolInput.file_path];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
};

/**
 * Shared fail-closed tool-use gate for certified isolated sessions (invoked from Claude `canUseTool`).
 */
export const evaluateIsolatedReadOnlyToolUse = (input: {
  readonly policy: IsolatedReadOnlyPolicy;
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly cwd: string | null;
}): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } => {
  if (input.policy.mcpAllowed !== false) {
    return { allowed: false, reason: "Isolated session policy is invalid (mcpAllowed !== false)." };
  }
  if (input.policy.mode === "reply_only") {
    return {
      allowed: false,
      reason: `Isolated reply_only session forbids all tool calls (blocked ${input.toolName}).`,
    };
  }
  if (!(ISOLATED_READ_ONLY_ALLOWED_TOOLS as ReadonlyArray<string>).includes(input.toolName)) {
    return {
      allowed: false,
      reason: `Isolated read_only_scoped session only permits Read/Glob/Grep (blocked ${input.toolName}).`,
    };
  }
  if (input.policy.allowedReadRoots.length === 0) {
    return {
      allowed: false,
      reason: "Isolated read_only_scoped session has no certified read roots.",
    };
  }

  const rawPath = extractIsolatedToolPath(input.toolName, input.toolInput);
  if (rawPath === null) {
    return {
      allowed: false,
      reason: `Isolated read_only_scoped session requires an explicit path for ${input.toolName}.`,
    };
  }
  if (isUncOrNetworkPath(rawPath)) {
    return {
      allowed: false,
      reason: `Isolated read_only_scoped session blocked UNC/network path: ${rawPath}`,
    };
  }
  if (input.toolName === "Glob" && typeof input.toolInput.pattern === "string") {
    const pattern = input.toolInput.pattern.trim();
    if (
      isUncOrNetworkPath(pattern) ||
      isAbsoluteLocalPath(pattern) ||
      hasTraversalSegment(pattern)
    ) {
      return {
        allowed: false,
        reason: `Isolated read_only_scoped session blocked unsafe Glob pattern: ${pattern}`,
      };
    }
  }

  let candidatePath: string;
  if (isAbsoluteLocalPath(rawPath)) {
    candidatePath = rawPath;
  } else {
    if (
      input.cwd === null ||
      input.cwd.trim().length === 0 ||
      isUncOrNetworkPath(input.cwd) ||
      !input.policy.allowedReadRoots.some((root) => isRealPathWithinRoot(input.cwd!, root))
    ) {
      return {
        allowed: false,
        reason: `Isolated read_only_scoped session blocked relative path without a certified cwd: ${rawPath}`,
      };
    }
    // Preserve `..` after symlinks verbatim so isRealPathWithinRoot resolves symlinks in OS order.
    candidatePath = joinPhysical(input.cwd, rawPath);
  }

  const contained = input.policy.allowedReadRoots.some((root) =>
    isRealPathWithinRoot(candidatePath, root),
  );
  if (!contained) {
    return {
      allowed: false,
      reason: `Isolated read_only_scoped session blocked path outside allowedReadRoots: ${rawPath}`,
    };
  }
  return { allowed: true };
};

export interface IsolatedTurnRequest {
  readonly roomId: RoomId;
  readonly roundId: string;
  readonly turnId: string;
  readonly attemptKey: string;
  readonly instanceId: RoomMemberInstanceId;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly policy: IsolatedReadOnlyPolicy;
  readonly mountedReadRoots: ReadonlyArray<string>;
}

export interface IsolatedTurnResult {
  readonly text: string;
  readonly providerSessionId: ProviderSessionId;
  readonly providerTurnId: ProviderTurnId | null;
}

export interface IsolatedTurnSessionPortShape {
  readonly runIsolatedTurn: (
    request: IsolatedTurnRequest,
  ) => Effect.Effect<IsolatedTurnResult, IsolatedTurnSessionError>;
  readonly stopSessionsForRoom: (roomId: RoomId) => Effect.Effect<ReadonlyArray<ProviderSessionId>>;
}

export class IsolatedTurnSessionPort extends Context.Service<
  IsolatedTurnSessionPort,
  IsolatedTurnSessionPortShape
>()("n9/rooms/round/IsolatedTurnSessionPort") {}

interface ActiveIsolatedSessionHandle {
  readonly roomId: RoomId;
  readonly providerSessionId: ProviderSessionId;
  readonly fiber: Fiber.Fiber<IsolatedTurnResult, IsolatedTurnSessionError>;
}

export const makeIsolatedTurnSessionPort = Effect.fn("IsolatedTurnSessionPort.make")(function* (
  registry: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape,
) {
  const activeSessions = yield* Ref.make(new Map<string, ActiveIsolatedSessionHandle>());

  const runIsolatedTurn: IsolatedTurnSessionPortShape["runIsolatedTurn"] = Effect.fn(
    "IsolatedTurnSessionPort.runIsolatedTurn",
  )(function* (request) {
    // 1. Fail-closed policy & root containment validation BEFORE any adapter lookup or launch.
    const validatedPolicy = yield* validateIsolatedReadOnlyPolicy({
      policy: request.policy,
      mountedReadRoots: request.mountedReadRoots,
    });

    // 2. Lookup adapter and fail-closed on driver allowlist BEFORE openSession/spawn.
    const adapter = yield* registry.get(request.modelSelection.instanceId).pipe(
      Effect.mapError((err) => {
        if (err._tag === "ProviderAdapterRegistryLookupError") {
          return new IsolatedSessionUnsupportedDriverError({
            driver: ProviderDriverKind.make(request.modelSelection.instanceId),
            instanceId: request.modelSelection.instanceId,
            detail: `No certified provider adapter found for instance '${request.modelSelection.instanceId}'.`,
          });
        }
        return new IsolatedSessionExecutionError({
          detail: `Failed to resolve provider adapter for '${request.modelSelection.instanceId}': ${err.message}`,
          cause: err,
        });
      }),
    );

    yield* assertDriverSupportsIsolatedSession({
      driver: adapter.driver,
      instanceId: request.modelSelection.instanceId,
      supportsIsolatedReadOnly: adapter.supportsIsolatedReadOnly,
    });

    const providerSessionId = ProviderSessionId.make(`isolated:${request.attemptKey}`);
    const threadId = ThreadId.make(`isolated-thread:${request.attemptKey}`);
    const runId = RunId.make(`isolated-run:${request.attemptKey}`);
    const attemptId = RunAttemptId.make(`isolated-attempt:${request.attemptKey}`);
    const rootNodeId = NodeId.make(`isolated-node:${request.attemptKey}`);
    const messageId = MessageId.make(`isolated-msg:${request.attemptKey}`);
    const sessionCwd =
      validatedPolicy.mode === "read_only_scoped"
        ? (validatedPolicy.allowedReadRoots[0] ?? null)
        : null;
    const runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: sessionCwd,
      approvalPolicy: "never",
      sandboxPolicy: READ_ONLY_SANDBOX_POLICY,
      maxRuntimeMode: "approval-required",
    };

    const executeEffect = Effect.scoped(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const sessionRuntime = yield* adapter
          .openSession({
            threadId,
            providerSessionId,
            modelSelection: request.modelSelection,
            runtimePolicy,
            isolatedReadOnly: validatedPolicy,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new IsolatedSessionExecutionError({
                  detail: `Failed to open isolated session ${providerSessionId}: ${cause.message}`,
                  cause,
                }),
            ),
          );

        const subscription =
          sessionRuntime.subscribeEvents === undefined
            ? { events: sessionRuntime.events, close: Effect.void }
            : yield* sessionRuntime.subscribeEvents;
        yield* Effect.addFinalizer(() => subscription.close.pipe(Effect.ignore));

        const providerThread = yield* sessionRuntime
          .ensureThread({
            threadId,
            title: `Isolated Round ${request.roundId}`,
            modelSelection: request.modelSelection,
            runtimePolicy,
            providerSessionId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new IsolatedSessionExecutionError({
                  detail: `Failed to ensure isolated provider thread: ${cause.message}`,
                  cause,
                }),
            ),
          );

        const appThread = {
          id: threadId,
          projectId: null,
          title: `Isolated Round ${request.roundId}`,
          titleRenamed: true,
          modelSelection: request.modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          workspace: undefined,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          archivedAt: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: "root",
          },
        } as unknown as OrchestrationV2AppThread;

        const collectorFiber = yield* subscription.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runFold(
            () => ({
              text: "",
              providerTurnId: null as ProviderTurnId | null,
              terminalStatus: null as "completed" | "failed" | "interrupted" | "cancelled" | null,
              failureDetail: null as string | null,
            }),
            (state, event) => {
              if (event.type === "message.updated" && event.message.role === "assistant") {
                return {
                  ...state,
                  text: event.message.text,
                };
              }
              if (event.type === "turn.terminal") {
                return {
                  ...state,
                  providerTurnId: event.providerTurnId,
                  terminalStatus: event.status,
                  failureDetail:
                    event.status === "failed"
                      ? event.failure.message
                      : event.status !== "completed"
                        ? (event.reason ?? `Isolated turn ended with status ${event.status}.`)
                        : null,
                };
              }
              return state;
            },
          ),
          Effect.mapError(
            (cause) =>
              new IsolatedSessionExecutionError({
                detail: `Isolated session event stream failed: ${cause.message}`,
                cause,
              }),
          ),
          Effect.forkScoped,
        );

        yield* sessionRuntime
          .startTurn({
            appThread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId,
            rootNodeId,
            providerThread,
            message: {
              messageId,
              text: request.prompt,
              attachments: [],
              createdBy: "user",
              creationSource: "server",
            },
            modelSelection: request.modelSelection,
            runtimePolicy,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new IsolatedSessionExecutionError({
                  detail: `Failed to start isolated turn: ${cause.message}`,
                  cause,
                }),
            ),
          );

        const collected = yield* Fiber.join(collectorFiber);
        if (collected.terminalStatus !== "completed") {
          return yield* new IsolatedSessionExecutionError({
            detail:
              collected.failureDetail ??
              `Isolated turn terminated abnormally (${String(collected.terminalStatus)}).`,
          });
        }
        return {
          text: collected.text,
          providerSessionId,
          providerTurnId: collected.providerTurnId,
        } satisfies IsolatedTurnResult;
      }),
    );

    const fiber = yield* Effect.forkDetach(executeEffect);
    yield* Ref.update(activeSessions, (current) => {
      const next = new Map(current);
      next.set(providerSessionId, { roomId: request.roomId, providerSessionId, fiber });
      return next;
    });

    return yield* Fiber.join(fiber).pipe(
      Effect.ensuring(
        Ref.update(activeSessions, (current) => {
          const next = new Map(current);
          next.delete(providerSessionId);
          return next;
        }),
      ),
    );
  });

  const stopSessionsForRoom: IsolatedTurnSessionPortShape["stopSessionsForRoom"] = Effect.fn(
    "IsolatedTurnSessionPort.stopSessionsForRoom",
  )(function* (roomId) {
    const handles = yield* Ref.modify(activeSessions, (current) => {
      const matching: Array<ActiveIsolatedSessionHandle> = [];
      const remaining = new Map(current);
      for (const [key, handle] of current) {
        if (handle.roomId === roomId) {
          matching.push(handle);
          remaining.delete(key);
        }
      }
      return [matching, remaining] as const;
    });
    const confirmed: Array<ProviderSessionId> = [];
    for (const handle of handles) {
      yield* Fiber.interrupt(handle.fiber).pipe(Effect.ignore);
      confirmed.push(handle.providerSessionId);
    }
    return confirmed;
  });

  return IsolatedTurnSessionPort.of({
    runIsolatedTurn,
    stopSessionsForRoom,
  });
});

export const layerFromAdapterRegistry: Layer.Layer<
  IsolatedTurnSessionPort,
  never,
  ProviderAdapterRegistry.ProviderAdapterRegistryV2
> = Layer.effect(
  IsolatedTurnSessionPort,
  Effect.flatMap(ProviderAdapterRegistry.ProviderAdapterRegistryV2, makeIsolatedTurnSessionPort),
);
