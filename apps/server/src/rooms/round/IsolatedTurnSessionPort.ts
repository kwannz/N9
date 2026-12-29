// 职责：为 Wave 1 group-engine 提供启动期强制的只读/无 MCP 隔离会话端口与 fail-closed 准入校验。
// 边界：位于 ProviderAdapterRegistryV2 之上，在 openSession/spawn/MCP 签发之前拒绝非法策略或未认证驱动；复用 ThreadAccessPolicyPort 路径包含校验。
// 不变量：仅允许显式认证驱动（CERTIFIED_ISOLATED_MODERATOR_DRIVERS 且 supportsIsolatedReadOnly === true）启动隔离会话；mcpAllowed 必须为字面量 false；越界/UNC/symlink 路径一律拒绝。
// oxlint-disable effecttsgo/node-builtin-import -- Pure absolute path & containment validation before adapter launch.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  CERTIFIED_ISOLATED_MODERATOR_DRIVERS,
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
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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

const CERTIFIED_ISOLATED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  CERTIFIED_ISOLATED_MODERATOR_DRIVERS.map((driver) => ProviderDriverKind.make(driver)),
);

const SUPPORTED_ISOLATED_DRIVERS_LABEL = CERTIFIED_ISOLATED_MODERATOR_DRIVERS.join(", ");

const unsupportedDriverDetail = (driver: ProviderDriverKind, instanceId: ProviderInstanceId) =>
  `Provider driver '${driver}' (instance '${instanceId}') does not support launch-enforced isolated read-only moderator sessions. Supported Lead drivers: ${SUPPORTED_ISOLATED_DRIVERS_LABEL}. Switch the Lead to a supported provider or use free_form / round_robin mode.`;

const unsupportedIsolatedModeDetail = (
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  mode: IsolatedReadOnlyPolicy["mode"],
) =>
  `Provider driver '${driver}' (instance '${instanceId}') only supports isolated 'reply_only' mode (rejected '${mode}' because scoped allowedReadRoots cannot be launch-enforced).`;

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

export class IsolatedSessionInterruptedError extends Schema.TaggedError<IsolatedSessionInterruptedError>()(
  "IsolatedSessionInterruptedError",
  {
    providerSessionId: ProviderSessionId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type IsolatedTurnSessionError =
  | IsolatedSessionPolicyError
  | IsolatedSessionUnsupportedDriverError
  | IsolatedSessionInterruptedError
  | IsolatedSessionExecutionError;

const isWindowsDrivePrefix = (value: string): boolean => /^[a-zA-Z]:/u.test(value);

const isWindowsDriveRelativePath = (value: string): boolean => /^[a-zA-Z]:(?![\\/])/u.test(value);

const isPosixWindowsStylePath = (value: string): boolean =>
  NodePath.sep !== "\\" && (value.startsWith("\\") || isWindowsDrivePrefix(value));

const isAbsoluteLocalPath = (value: string): boolean => NodePath.isAbsolute(value);

const isTildePath = (value: string): boolean => value.startsWith("~");

const canonicalizeAllowedRootsOnly = (
  roots: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly canonicalRoots: ReadonlyArray<string> }
  | { readonly ok: false; readonly rootPath: string; readonly detail: string } => {
  const canonicalRoots: Array<string> = [];
  const seen = new Set<string>();
  for (const rawRoot of roots) {
    if (
      typeof rawRoot !== "string" ||
      rawRoot.length === 0 ||
      rawRoot !== rawRoot.trim() ||
      rawRoot.includes("\0") ||
      isTildePath(rawRoot) ||
      isWindowsDriveRelativePath(rawRoot) ||
      isPosixWindowsStylePath(rawRoot)
    ) {
      return {
        ok: false,
        rootPath: String(rawRoot),
        detail: "Isolated read-only root must be a clean non-empty local path.",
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
  readonly policyMode?: IsolatedReadOnlyPolicy["mode"];
}): Effect.Effect<void, IsolatedSessionUnsupportedDriverError> =>
  !CERTIFIED_ISOLATED_DRIVERS.has(input.driver) || input.supportsIsolatedReadOnly !== true
    ? Effect.fail(
        new IsolatedSessionUnsupportedDriverError({
          driver: input.driver,
          instanceId: input.instanceId,
          detail: unsupportedDriverDetail(input.driver, input.instanceId),
        }),
      )
    : input.driver === "codex" && input.policyMode === "read_only_scoped"
      ? Effect.fail(
          new IsolatedSessionUnsupportedDriverError({
            driver: input.driver,
            instanceId: input.instanceId,
            detail: unsupportedIsolatedModeDetail(input.driver, input.instanceId, input.policyMode),
          }),
        )
      : Effect.void;

const hasTraversalSegment = (pattern: string): boolean =>
  pattern.split(/[\\/]+/u).some((segment) => segment === "..");

const MAX_SYMLINK_SCAN_ENTRIES = 4096;
const MAX_SYMLINK_SCAN_DEPTH = 8;

const validateRawPathArgument = (
  raw: unknown,
  label: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string } => {
  if (typeof raw !== "string" || raw.length === 0) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session requires a non-empty ${label}.`,
    };
  }
  if (raw !== raw.trim()) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked ${label} with leading or trailing whitespace.`,
    };
  }
  if (raw.includes("\0")) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked ${label} containing null byte.`,
    };
  }
  if (isTildePath(raw)) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked home-relative (~) ${label}: ${raw}`,
    };
  }
  if (isWindowsDriveRelativePath(raw)) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked drive-relative ${label}: ${raw}`,
    };
  }
  if (isUncOrNetworkPath(raw)) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked UNC/network ${label}: ${raw}`,
    };
  }
  if (isPosixWindowsStylePath(raw)) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked Windows-style path on POSIX in ${label}: ${raw}`,
    };
  }
  if (hasTraversalSegment(raw)) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked traversal (..) in ${label}: ${raw}`,
    };
  }
  return { ok: true, value: raw };
};

const hasCharacterClassDotTraversal = (pattern: string): boolean => {
  if (/\.\[|\]\.|\[\.\]/u.test(pattern)) return true;
  for (const segment of pattern.split("/")) {
    if (segment.includes("[") && /^(?:\.|\[[^\]]*\])+$/u.test(segment)) {
      return true;
    }
  }
  return false;
};

const validateRelativeGlobExpression = (
  raw: unknown,
  label: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string } => {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: `Isolated read_only_scoped session blocked invalid ${label}.` };
  }
  if (raw !== raw.trim()) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked ${label} with leading or trailing whitespace.`,
    };
  }
  if (raw.includes("\0")) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked ${label} containing null byte.`,
    };
  }
  if (
    raw.includes("{") ||
    raw.includes("}") ||
    raw.includes("\\") ||
    raw.includes(",") ||
    raw.includes("~") ||
    raw.startsWith("/") ||
    raw.includes("..") ||
    /[a-zA-Z]:/u.test(raw) ||
    isUncOrNetworkPath(raw) ||
    isAbsoluteLocalPath(raw) ||
    hasTraversalSegment(raw) ||
    hasCharacterClassDotTraversal(raw)
  ) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked unsafe ${label}: ${raw}`,
    };
  }
  return { ok: true, value: raw };
};

const extractStaticGlobPrefix = (pattern: string): string | null => {
  const segments = pattern.split(/[\\/]+/u);
  const staticSegments: Array<string> = [];
  for (const segment of segments) {
    if (segment.length === 0 || /[*?[\]{}]/u.test(segment)) break;
    staticSegments.push(segment);
  }
  return staticSegments.length === 0 ? null : staticSegments.join(NodePath.sep);
};

const hasEscapingSymlinkInDirectory = (
  targetPath: string,
  allowedReadRoots: ReadonlyArray<string>,
): boolean => {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(targetPath);
  } catch {
    return true;
  }
  if (stat.isSymbolicLink()) {
    if (!allowedReadRoots.some((root) => isRealPathWithinRoot(targetPath, root))) {
      return true;
    }
    const targetCanonical = canonicalizeExistingLocalPath(targetPath);
    if (targetCanonical === null) return true;
    try {
      stat = NodeFS.lstatSync(targetCanonical);
    } catch {
      return true;
    }
    if (!stat.isDirectory()) return false;
  } else if (!stat.isDirectory()) {
    return false;
  }

  const startCanonical = canonicalizeExistingLocalPath(targetPath);
  if (startCanonical === null) return true;

  const visited = new Set<string>([startCanonical]);
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: startCanonical, depth: 0 },
  ];
  let scanned = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_SYMLINK_SCAN_ENTRIES) return true;
      const entryPath = joinPhysical(current.dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (!allowedReadRoots.some((root) => isRealPathWithinRoot(entryPath, root))) {
          return true;
        }
        const linkRealPath = canonicalizeExistingLocalPath(entryPath);
        if (linkRealPath === null) return true;
        let linkStat: NodeFS.Stats;
        try {
          linkStat = NodeFS.lstatSync(linkRealPath);
        } catch {
          return true;
        }
        if (linkStat.isDirectory() && !visited.has(linkRealPath)) {
          if (current.depth >= MAX_SYMLINK_SCAN_DEPTH) return true;
          visited.add(linkRealPath);
          queue.push({ dir: linkRealPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isDirectory() && !visited.has(entryPath)) {
        if (current.depth >= MAX_SYMLINK_SCAN_DEPTH) return true;
        visited.add(entryPath);
        queue.push({ dir: entryPath, depth: current.depth + 1 });
      }
    }
  }
  return false;
};

const validateCertifiedCwd = (
  cwd: string | null,
  allowedReadRoots: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly cwd: string }
  | { readonly ok: false; readonly reason: string } => {
  if (cwd === null) {
    return {
      ok: false,
      reason: "Isolated read_only_scoped session requires a certified cwd inside allowedReadRoots.",
    };
  }
  const checked = validateRawPathArgument(cwd, "cwd");
  if (!checked.ok) return checked;
  if (!isAbsoluteLocalPath(checked.value)) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked non-absolute cwd: ${checked.value}`,
    };
  }
  if (!allowedReadRoots.some((root) => isRealPathWithinRoot(checked.value, root))) {
    return {
      ok: false,
      reason: `Isolated read_only_scoped session blocked cwd outside allowedReadRoots: ${checked.value}`,
    };
  }
  return { ok: true, cwd: checked.value };
};

/**
 * Shared fail-closed tool-use gate for certified isolated sessions (invoked from Claude `PreToolUse` and `canUseTool`).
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

  let candidatePath: string;
  if (input.toolName === "Read") {
    const checkedPath = validateRawPathArgument(input.toolInput.file_path, "Read.file_path");
    if (!checkedPath.ok) return { allowed: false, reason: checkedPath.reason };
    if (isAbsoluteLocalPath(checkedPath.value)) {
      candidatePath = checkedPath.value;
    } else {
      const validCwd = validateCertifiedCwd(input.cwd, input.policy.allowedReadRoots);
      if (!validCwd.ok) return { allowed: false, reason: validCwd.reason };
      candidatePath = joinPhysical(validCwd.cwd, checkedPath.value);
    }
    if (!NodePath.isAbsolute(candidatePath)) {
      return {
        allowed: false,
        reason: `Isolated read_only_scoped session blocked non-native absolute path: ${candidatePath}`,
      };
    }
  } else {
    // Glob or Grep: validate explicit `path` when provided; otherwise validate default `cwd`.
    if (input.toolInput.path !== undefined) {
      const checkedPath = validateRawPathArgument(input.toolInput.path, `${input.toolName}.path`);
      if (!checkedPath.ok) return { allowed: false, reason: checkedPath.reason };
      if (isAbsoluteLocalPath(checkedPath.value)) {
        candidatePath = checkedPath.value;
      } else {
        const validCwd = validateCertifiedCwd(input.cwd, input.policy.allowedReadRoots);
        if (!validCwd.ok) return { allowed: false, reason: validCwd.reason };
        candidatePath = joinPhysical(validCwd.cwd, checkedPath.value);
      }
    } else {
      const validCwd = validateCertifiedCwd(input.cwd, input.policy.allowedReadRoots);
      if (!validCwd.ok) return { allowed: false, reason: validCwd.reason };
      candidatePath = validCwd.cwd;
    }
    if (!NodePath.isAbsolute(candidatePath)) {
      return {
        allowed: false,
        reason: `Isolated read_only_scoped session blocked non-native absolute path: ${candidatePath}`,
      };
    }

    if (input.toolName === "Glob") {
      if (input.toolInput.pattern !== undefined) {
        const checkedPattern = validateRelativeGlobExpression(
          input.toolInput.pattern,
          "Glob.pattern",
        );
        if (!checkedPattern.ok) return { allowed: false, reason: checkedPattern.reason };
        const staticPrefix = extractStaticGlobPrefix(checkedPattern.value);
        if (staticPrefix !== null) {
          const prefixPath = joinPhysical(candidatePath, staticPrefix);
          if (
            !NodePath.isAbsolute(prefixPath) ||
            !input.policy.allowedReadRoots.some((root) => isRealPathWithinRoot(prefixPath, root))
          ) {
            return {
              allowed: false,
              reason: `Isolated read_only_scoped session blocked Glob pattern resolving outside allowedReadRoots: ${checkedPattern.value}`,
            };
          }
        }
      }
    } else if (input.toolName === "Grep") {
      if (input.toolInput.glob !== undefined) {
        const checkedGlob = validateRelativeGlobExpression(input.toolInput.glob, "Grep.glob");
        if (!checkedGlob.ok) return { allowed: false, reason: checkedGlob.reason };
        const staticPrefix = extractStaticGlobPrefix(checkedGlob.value);
        if (staticPrefix !== null) {
          const prefixPath = joinPhysical(candidatePath, staticPrefix);
          if (
            !NodePath.isAbsolute(prefixPath) ||
            !input.policy.allowedReadRoots.some((root) => isRealPathWithinRoot(prefixPath, root))
          ) {
            return {
              allowed: false,
              reason: `Isolated read_only_scoped session blocked Grep glob resolving outside allowedReadRoots: ${checkedGlob.value}`,
            };
          }
        }
      }
    }
  }

  const contained = input.policy.allowedReadRoots.some((root) =>
    isRealPathWithinRoot(candidatePath, root),
  );
  if (!contained) {
    return {
      allowed: false,
      reason: `Isolated read_only_scoped session blocked path outside allowedReadRoots: ${candidatePath}`,
    };
  }

  if (
    (input.toolName === "Glob" || input.toolName === "Grep") &&
    hasEscapingSymlinkInDirectory(candidatePath, input.policy.allowedReadRoots)
  ) {
    return {
      allowed: false,
      reason: `Isolated read_only_scoped session blocked ${input.toolName} over directory containing escaping symlink: ${candidatePath}`,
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
  readonly expectedStopEpoch?: number;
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
  readonly getRoomStopEpoch?: (roomId: RoomId) => Effect.Effect<number>;
}

export class IsolatedTurnSessionPort extends Context.Service<
  IsolatedTurnSessionPort,
  IsolatedTurnSessionPortShape
>()("n9/rooms/round/IsolatedTurnSessionPort") {}

interface ActiveIsolatedSessionHandle {
  readonly roomId: RoomId;
  readonly providerSessionId: ProviderSessionId;
  readonly stoppedDeferred: Deferred.Deferred<void>;
  cancelled: boolean;
  fiber: Fiber.Fiber<IsolatedTurnResult, IsolatedTurnSessionError> | null;
}

interface IsolatedSessionPortState {
  readonly stopEpochs: Map<string, number>;
  readonly sessions: Map<string, ActiveIsolatedSessionHandle>;
}

export const makeIsolatedTurnSessionPort = Effect.fn("IsolatedTurnSessionPort.make")(function* (
  registry: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape,
) {
  const stateRef = yield* Ref.make<IsolatedSessionPortState>({
    stopEpochs: new Map(),
    sessions: new Map(),
  });

  const getRoomStopEpoch: NonNullable<IsolatedTurnSessionPortShape["getRoomStopEpoch"]> = (
    roomId,
  ) => Ref.get(stateRef).pipe(Effect.map((state) => state.stopEpochs.get(roomId) ?? 0));

  const runIsolatedTurn: IsolatedTurnSessionPortShape["runIsolatedTurn"] = Effect.fn(
    "IsolatedTurnSessionPort.runIsolatedTurn",
  )(function* (request) {
    // 1. Fail-closed policy & root containment validation BEFORE any adapter lookup or launch.
    const validatedPolicy = yield* validateIsolatedReadOnlyPolicy({
      policy: request.policy,
      mountedReadRoots: request.mountedReadRoots,
    });

    // 2. Check driver allowlist via metadata before instantiating adapter when available, then verify adapter certification.
    if (registry.getMetadata !== undefined) {
      const metadata = yield* registry.getMetadata(request.modelSelection.instanceId).pipe(
        Effect.mapError((err) => {
          if (err._tag === "ProviderAdapterRegistryLookupError") {
            return new IsolatedSessionUnsupportedDriverError({
              driver: ProviderDriverKind.make(request.modelSelection.instanceId),
              instanceId: request.modelSelection.instanceId,
              detail: `No certified provider adapter found for instance '${request.modelSelection.instanceId}'.`,
            });
          }
          return new IsolatedSessionExecutionError({
            detail: `Failed to resolve provider metadata for '${request.modelSelection.instanceId}': ${err.message}`,
            cause: err,
          });
        }),
      );
      if (!CERTIFIED_ISOLATED_DRIVERS.has(metadata.driver)) {
        return yield* new IsolatedSessionUnsupportedDriverError({
          driver: metadata.driver,
          instanceId: request.modelSelection.instanceId,
          detail: unsupportedDriverDetail(metadata.driver, request.modelSelection.instanceId),
        });
      }
      if (metadata.driver === "codex" && validatedPolicy.mode === "read_only_scoped") {
        return yield* new IsolatedSessionUnsupportedDriverError({
          driver: metadata.driver,
          instanceId: request.modelSelection.instanceId,
          detail: unsupportedIsolatedModeDetail(
            metadata.driver,
            request.modelSelection.instanceId,
            validatedPolicy.mode,
          ),
        });
      }
    }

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
      policyMode: validatedPolicy.mode,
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
            : yield* sessionRuntime.subscribeEvents();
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

    const stoppedDeferred = yield* Deferred.make<void>();
    const handle: ActiveIsolatedSessionHandle = {
      roomId: request.roomId,
      providerSessionId,
      stoppedDeferred,
      cancelled: false,
      fiber: null,
    };

    const cleanupHandle = Ref.update(stateRef, (current) => {
      if (current.sessions.get(providerSessionId) !== handle) return current;
      const nextSessions = new Map(current.sessions);
      nextSessions.delete(providerSessionId);
      return { ...current, sessions: nextSessions };
    }).pipe(Effect.andThen(Deferred.succeed(stoppedDeferred, undefined).pipe(Effect.ignore)));

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Pre-register handle BEFORE openSession/fork and fence against room stopEpoch.
        const registered = yield* Ref.modify(stateRef, (current) => {
          const currentEpoch = current.stopEpochs.get(request.roomId) ?? 0;
          if (
            request.expectedStopEpoch !== undefined &&
            currentEpoch !== request.expectedStopEpoch
          ) {
            return [false, current] as const;
          }
          const nextSessions = new Map(current.sessions);
          nextSessions.set(providerSessionId, handle);
          return [true, { ...current, sessions: nextSessions }] as const;
        });
        if (!registered) {
          yield* Deferred.succeed(stoppedDeferred, undefined).pipe(Effect.ignore);
          return yield* new IsolatedSessionInterruptedError({
            providerSessionId,
            detail: `Isolated session ${providerSessionId} was fenced by a room stop before launch.`,
          });
        }

        const fiber = yield* Effect.forkDetach(executeEffect);
        const cancelledBeforeAttach = yield* Ref.modify(stateRef, (current) => {
          handle.fiber = fiber;
          return [handle.cancelled, current] as const;
        });
        if (cancelledBeforeAttach) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          yield* cleanupHandle;
          return yield* new IsolatedSessionInterruptedError({
            providerSessionId,
            detail: `Isolated session ${providerSessionId} was stopped before launch completed.`,
          });
        }

        const exit = yield* restore(Fiber.await(fiber)).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(fiber).pipe(Effect.ignore)),
          Effect.ensuring(cleanupHandle),
        );

        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        if (Cause.hasInterruptsOnly(exit.cause) || handle.cancelled) {
          return yield* new IsolatedSessionInterruptedError({
            providerSessionId,
            detail: `Isolated session ${providerSessionId} was interrupted by room stop.`,
          });
        }
        return yield* Effect.failCause(exit.cause);
      }),
    );
  });

  const stopSessionsForRoom: IsolatedTurnSessionPortShape["stopSessionsForRoom"] = Effect.fn(
    "IsolatedTurnSessionPort.stopSessionsForRoom",
  )(function* (roomId) {
    // Advance stopEpoch and dispatch interrupts for every matching handle inside uninterruptibleMask
    // so an external interrupt cannot strand sibling sessions, and only remove handles once stopped.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const handles = yield* Ref.modify(stateRef, (current) => {
          const nextEpochs = new Map(current.stopEpochs);
          nextEpochs.set(roomId, (nextEpochs.get(roomId) ?? 0) + 1);
          const matching: Array<ActiveIsolatedSessionHandle> = [];
          for (const handle of current.sessions.values()) {
            if (handle.roomId === roomId) {
              handle.cancelled = true;
              matching.push(handle);
            }
          }
          return [matching, { stopEpochs: nextEpochs, sessions: current.sessions }] as const;
        });

        if (handles.length === 0) return [];

        const interruptFibers: Array<Fiber.Fiber<void>> = [];
        for (const handle of handles) {
          if (handle.fiber !== null) {
            interruptFibers.push(
              yield* Effect.forkDetach(Fiber.interrupt(handle.fiber).pipe(Effect.ignore)),
            );
          }
        }

        yield* restore(
          Effect.forEach(
            handles,
            (handle) =>
              (handle.fiber !== null
                ? Fiber.await(handle.fiber)
                : Deferred.await(handle.stoppedDeferred)
              ).pipe(Effect.ignore),
            { concurrency: "unbounded" },
          ),
        );

        yield* Effect.forEach(interruptFibers, (fiber) => Fiber.await(fiber).pipe(Effect.ignore), {
          concurrency: "unbounded",
        });

        yield* Ref.update(stateRef, (current) => {
          const nextSessions = new Map(current.sessions);
          for (const handle of handles) {
            if (nextSessions.get(handle.providerSessionId) === handle) {
              nextSessions.delete(handle.providerSessionId);
            }
          }
          return { ...current, sessions: nextSessions };
        });

        return handles.map((handle) => handle.providerSessionId);
      }),
    );
  });

  return IsolatedTurnSessionPort.of({
    runIsolatedTurn,
    stopSessionsForRoom,
    getRoomStopEpoch,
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
