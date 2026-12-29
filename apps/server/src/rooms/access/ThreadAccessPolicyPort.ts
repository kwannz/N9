// 职责：定义无持久化耦合的 ThreadAccessPolicyPort 上下文端口与统一策略求值纯函数，供 Orchestrator 与 RuntimePolicyV2 共享强制边界。
// 边界：纯 Context.Reference、路径包含校验与策略求值，不依赖 SqlClient 或 rooms 表；默认值为 undefined（未挂载时对普通非 Room 线程零影响）。
// 不变量：tombstoned 与未授权 projectId 一律 fail-closed 拒绝；0-folder 或 read-only 挂载强制上限 approval-required；worktreePath 必须严格位于授权根目录内。
// oxlint-disable effecttsgo/node-builtin-import -- Pure path normalization and lstat/readlink containment checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  ProjectId,
  RoomFolderAccessMode,
  RoomId,
  RoomMemberInstanceId,
  RoomOrchestrationPolicy,
  RuntimeMode,
  ThreadId,
} from "@n9tools/contracts";
import { isNetworkPath } from "@n9tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { memberThreadRuntimeCeiling } from "../memberUpgrade.ts";

export type ThreadAccessResolution =
  | { readonly kind: "unmanaged" }
  | {
      readonly kind: "tombstoned";
      readonly roomId: RoomId;
      readonly instanceId: RoomMemberInstanceId;
      /** Distinguishes legacy-room revocation from removed-member revocation in messages. */
      readonly reason?: "legacy_room";
    }
  | {
      readonly kind: "active_room_member";
      readonly roomId: RoomId;
      readonly instanceId: RoomMemberInstanceId;
      readonly effectiveRuntimeModeCeiling: RuntimeMode;
      readonly hostThreadRuntimeMode?: RuntimeMode;
      readonly allowedFolders: ReadonlyMap<ProjectId, RoomFolderAccessMode>;
      readonly isScratchZeroFolder: boolean;
      /** Exact projectId bound to this thread row (enforced for 0-folder scratch threads). */
      readonly boundProjectId: ProjectId;
      /** Per-thread isolated scratch root for 0-folder members; required to validate non-null worktreePath. */
      readonly scratchDir?: string;
      readonly allowMcp: boolean;
      readonly allowedTools?: ReadonlyArray<string> | null;
      readonly capabilities?: ReadonlyArray<string>;
      readonly orchestration?: RoomOrchestrationPolicy | undefined;
    };

export interface ThreadAccessPolicyPortShape {
  readonly resolveThreadAccess: (threadId: ThreadId) => Effect.Effect<ThreadAccessResolution>;
  readonly listRoomMemberThreadsForHost?: (
    hostThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>>;
}

export const ThreadAccessPolicyPort = Context.Reference<ThreadAccessPolicyPortShape | undefined>(
  "n9/rooms/ThreadAccessPolicyPort",
  { defaultValue: () => undefined },
);

export const resolveThreadAccessOrUnmanaged = Effect.fn(
  "ThreadAccessPolicyPort.resolveThreadAccessOrUnmanaged",
)(function* (threadId: ThreadId) {
  const port = yield* ThreadAccessPolicyPort;
  return port === undefined
    ? ({ kind: "unmanaged" } satisfies ThreadAccessResolution)
    : yield* port.resolveThreadAccess(threadId);
});

/** Normalized directory containment check that accepts nested subdirectories without false prefix matches. */
export const isPathWithinRoot = (candidatePath: string, rootPath: string): boolean => {
  const resolvedRoot = NodePath.resolve(rootPath);
  const resolvedCandidate = NodePath.resolve(candidatePath);
  const rel = NodePath.relative(resolvedRoot, resolvedCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel))
  );
};

const MAX_SYMLINK_HOPS = 40;

const UNC_DEVICE_PATH = /^\\\\\?\\unc(?:[\\/]|$)/i;

export const isUncOrNetworkPath = (value: string): boolean =>
  isNetworkPath(value) || UNC_DEVICE_PATH.test(value);

const getErrnoCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error
    ? typeof (error as { readonly code?: unknown }).code === "string"
      ? (error as { readonly code: string }).code
      : undefined
    : undefined;

export const normalizePhysicalRoot = (root: string, sep = NodePath.sep): string =>
  sep === "\\" && root === "/" ? "\\" : root;

const splitAbsolutePath = (input: string) => {
  const parsed = NodePath.parse(input);
  const separator = NodePath.sep === "\\" ? /[\\/]+/ : /\/+/;
  return {
    root: normalizePhysicalRoot(parsed.root),
    components: input
      .slice(parsed.root.length)
      .split(separator)
      .filter((component) => component.length > 0),
  };
};

export const joinPhysical = (base: string, component: string, sep = NodePath.sep): string => {
  if (sep === "\\") {
    // Windows accepts "/" as a root prefix; keep it from becoming a mixed "/\" UNC path.
    if (base === "/") return `\\${component}`;
    return base.endsWith("/") || base.endsWith("\\")
      ? `${base}${component}`
      : `${base}${sep}${component}`;
  }
  return base.endsWith(sep) ? `${base}${component}` : `${base}${sep}${component}`;
};

const parentPhysical = (value: string, root: string) => {
  const parent = NodePath.dirname(value);
  return parent.length === 0 || parent === value ? root : parent;
};

export const appendMissingSuffix = (base: string, suffix: string, sep = NodePath.sep): string => {
  const trimmed = suffix.replace(sep === "\\" ? /^[\\/]+/u : /^\/+/u, "");
  if (trimmed.length === 0) return base;
  return joinPhysical(base, trimmed, sep);
};

const endsWithSeparator = (value: string): boolean =>
  NodePath.sep === "\\" ? value.endsWith("/") || value.endsWith("\\") : value.endsWith("/");

const TRAILING_SEPARATOR = Symbol("trailing-separator");
type PhysicalComponent = string | typeof TRAILING_SEPARATOR;

interface ResolutionFrame {
  /** Remaining components for this frame, stored so `pop()` yields the next component. */
  readonly components: Array<PhysicalComponent>;
  /** Symlink path this frame is expanding; active while the frame stays on the stack. */
  readonly symlinkPath: string | null;
}

export type LocalPathResolution =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "denied" };

type PhysicalPathResolution =
  | {
      readonly kind: "resolved";
      readonly path: string;
      readonly existed: boolean;
      readonly sawMissing: boolean;
      readonly sawNonDir: boolean;
      readonly ascendedAfterMissing: boolean;
    }
  | { readonly kind: "missing"; readonly path: string }
  | { readonly kind: "loop"; readonly path: string }
  | { readonly kind: "unreadable"; readonly path: string }
  | { readonly kind: "denied" };

const isUnreadableFsCode = (code: string | undefined): boolean =>
  code === "EACCES" || code === "EPERM" || code === "EIO";

const probeDirectorySearch = (
  directoryPath: string,
): "ok" | "missing" | "unreadable" | "denied" => {
  try {
    NodeFS.accessSync(directoryPath, NodeFS.constants.X_OK);
    return "ok";
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    if (isUnreadableFsCode(code)) return "unreadable";
    return "denied";
  }
};

const isPathAtOrInside = (childPath: string, parentPath: string): boolean => {
  const rel = NodePath.relative(parentPath, childPath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel))
  );
};

const pendingComponents = (frames: ReadonlyArray<ResolutionFrame>): Array<string> => {
  const pending: Array<string> = [];
  for (let frameIndex = frames.length - 1; frameIndex >= 0; frameIndex--) {
    const components = frames[frameIndex]!.components;
    for (let index = components.length - 1; index >= 0; index--) {
      const component = components[index]!;
      if (typeof component === "string") pending.push(component);
    }
  }
  return pending;
};

const lexicalFailurePath = (
  base: string,
  pending: ReadonlyArray<string>,
  initialRoot: string,
): string => {
  let root = initialRoot;
  let resolved = base;
  for (const component of pending) {
    if (component === "." || component === "") continue;
    if (component === "..") {
      resolved = parentPhysical(resolved, root);
      continue;
    }
    const candidate = joinPhysical(resolved, component);
    resolved = isUncOrNetworkPath(candidate) ? base : candidate;
  }
  return resolved;
};

/**
 * Continues physical component-by-component resolution for a diagnostic failure path (for example
 * after EACCES or ELOOP). Pending components must not be folded lexically across `..` because an
 * intervening symlink can redirect parent traversal. Filesystem probes are best-effort here: an
 * unreadable or looping component is appended as-is and traversal continues.
 */
const resolvePendingComponents = (
  base: string,
  pending: ReadonlyArray<string>,
  initialRoot: string,
  clampFailedAncestor: boolean,
): string => {
  let root = initialRoot;
  let resolved = base;
  const remaining = pending.toReversed();
  let hops = 0;
  while (remaining.length > 0) {
    const component = remaining.pop()!;
    if (component === "." || component === "") continue;
    if (component === "..") {
      resolved = parentPhysical(resolved, root);
      if (clampFailedAncestor && !isPathAtOrInside(resolved, base)) return base;
      continue;
    }
    const candidate = joinPhysical(resolved, component);
    if (isUncOrNetworkPath(candidate)) return candidate;
    if (clampFailedAncestor && !isPathAtOrInside(candidate, base)) return base;
    let lstat: NodeFS.Stats | undefined;
    try {
      lstat = NodeFS.lstatSync(candidate);
    } catch {
      lstat = undefined;
    }
    if (lstat?.isSymbolicLink() === true && hops < MAX_SYMLINK_HOPS) {
      try {
        const linkTarget = NodeFS.readlinkSync(candidate);
        if (isUncOrNetworkPath(linkTarget)) return candidate;
        const targetParts = splitAbsolutePath(linkTarget);
        if (NodePath.isAbsolute(linkTarget)) {
          root = normalizePhysicalRoot(targetParts.root);
          if (isUncOrNetworkPath(root)) return candidate;
          resolved = root;
        }
        for (let index = targetParts.components.length - 1; index >= 0; index--) {
          remaining.push(targetParts.components[index]!);
        }
        hops += 1;
        continue;
      } catch {
        // Unreadable or dangling link: fall back to the literal component for the diagnostic path.
      }
    }
    resolved = candidate;
  }
  if (clampFailedAncestor && isPathAtOrInside(base, resolved)) return base;
  return resolved;
};

/**
 * Resolves symlinks and `..` in filesystem order (including dangling symlinks) up to
 * MAX_SYMLINK_HOPS; loop detection tracks only symlinks active on the current resolution stack.
 */
const resolvePhysicalPath = (targetPath: string): PhysicalPathResolution => {
  if (targetPath.length === 0) return { kind: "denied" };
  if (isUncOrNetworkPath(targetPath)) return { kind: "denied" };

  // Resolve components left-to-right, following symlinks genuinely and applying `..` to the
  // physical path already resolved.
  const absolute = NodePath.isAbsolute(targetPath)
    ? targetPath
    : `${process.cwd()}${NodePath.sep}${targetPath}`;
  const trailingSeparator = endsWithSeparator(absolute);
  const initial = splitAbsolutePath(absolute);
  let root = normalizePhysicalRoot(initial.root);
  if (isUncOrNetworkPath(root)) return { kind: "denied" };
  let resolved = root;
  let existingPrefix = root;
  const frames: Array<ResolutionFrame> = [
    { components: initial.components.toReversed(), symlinkPath: null },
  ];
  let hops = 0;
  let sawMissing = false;
  let sawNonDir = false;
  let ascendedAfterMissing = false;

  const failurePathAt = (candidate: string, clampFailedAncestor: boolean): string =>
    resolvePendingComponents(candidate, pendingComponents(frames), root, clampFailedAncestor);

  while (true) {
    let next: PhysicalComponent | undefined;
    while (frames.length > 0 && next === undefined) {
      const top = frames[frames.length - 1]!;
      next = top.components.pop();
      if (next === undefined) frames.pop();
    }
    if (next === undefined) break;
    if (next === TRAILING_SEPARATOR) continue;
    const component = next;
    if (component === "." || component === "") {
      if (component === "." && !sawMissing && !sawNonDir) {
        const probe = probeDirectorySearch(resolved);
        if (probe === "unreadable") {
          return { kind: "unreadable", path: resolved };
        }
        if (probe === "denied") return { kind: "denied" };
        if (probe === "missing") sawMissing = true;
      }
      continue;
    }
    if (component === "..") {
      if (!sawMissing && !sawNonDir) {
        const probe = probeDirectorySearch(resolved);
        if (probe === "unreadable") {
          return { kind: "unreadable", path: resolved };
        }
        if (probe === "denied") return { kind: "denied" };
        if (probe === "missing") sawMissing = true;
      }
      if (sawMissing) ascendedAfterMissing = true;
      resolved = parentPhysical(resolved, root);
      if (isPathWithinRoot(existingPrefix, resolved)) {
        existingPrefix = resolved;
      }
      continue;
    }
    const candidate = joinPhysical(resolved, component);
    if (isUncOrNetworkPath(candidate)) return { kind: "denied" };
    let lstat: NodeFS.Stats;
    try {
      lstat = NodeFS.lstatSync(candidate);
    } catch (lstatErr) {
      const lstatCode = getErrnoCode(lstatErr);
      if (lstatCode === "ENOENT" || lstatCode === "ENOTDIR") {
        sawMissing = true;
        // Nothing deeper can be a symlink until a later `..` returns to an existing parent.
        resolved = candidate;
        continue;
      }
      const failurePath = failurePathAt(candidate, isUnreadableFsCode(lstatCode));
      if (sawMissing || sawNonDir) return { kind: "missing", path: failurePath };
      if (lstatCode === "ELOOP") return { kind: "loop", path: failurePath };
      if (isUnreadableFsCode(lstatCode)) {
        return { kind: "unreadable", path: failurePath };
      }
      return { kind: "denied" };
    }
    if (lstat.isSymbolicLink()) {
      let linkTarget: string;
      try {
        linkTarget = NodeFS.readlinkSync(candidate);
      } catch (readlinkErr) {
        const readlinkCode = getErrnoCode(readlinkErr);
        const failurePath = lexicalFailurePath(candidate, pendingComponents(frames), root);
        if (sawMissing || sawNonDir) return { kind: "missing", path: failurePath };
        if (readlinkCode === "ENOENT") return { kind: "missing", path: failurePath };
        if (readlinkCode === "ELOOP") return { kind: "loop", path: failurePath };
        if (isUnreadableFsCode(readlinkCode)) {
          return { kind: "unreadable", path: failurePath };
        }
        return { kind: "denied" };
      }
      if (isUncOrNetworkPath(linkTarget)) return { kind: "denied" };
      const resolvedTarget = NodePath.isAbsolute(linkTarget)
        ? linkTarget
        : joinPhysical(resolved, linkTarget);
      if (isUncOrNetworkPath(resolvedTarget)) return { kind: "denied" };
      if (frames.some((frame) => frame.symlinkPath === candidate) || hops >= MAX_SYMLINK_HOPS) {
        if (sawMissing || sawNonDir) {
          return { kind: "missing", path: failurePathAt(candidate, false) };
        }
        return { kind: "loop", path: failurePathAt(candidate, false) };
      }
      hops += 1;
      const targetParts = splitAbsolutePath(linkTarget);
      const targetFrame: Array<PhysicalComponent> = [];
      // A trailing slash in a symlink target requires the resolved target to be a directory even
      // when the original path ends at the symlink. A synthetic marker keeps that requirement
      // attached to the target's final component instead of leaking onto later `..` traversal.
      if (endsWithSeparator(linkTarget)) targetFrame.push(TRAILING_SEPARATOR);
      for (let index = targetParts.components.length - 1; index >= 0; index--) {
        targetFrame.push(targetParts.components[index]!);
      }
      if (NodePath.isAbsolute(linkTarget)) {
        root = normalizePhysicalRoot(targetParts.root);
        if (isUncOrNetworkPath(root)) return { kind: "denied" };
        resolved = root;
        existingPrefix = root;
      }
      frames.push({ components: targetFrame, symlinkPath: candidate });
      continue;
    }
    if (
      !lstat.isDirectory() &&
      (trailingSeparator || frames.some((frame) => frame.components.length > 0))
    ) {
      sawNonDir = true;
    }
    resolved = candidate;
    existingPrefix = resolved;
  }
  if (isUncOrNetworkPath(resolved)) return { kind: "denied" };
  let canonical = resolved;
  if (existingPrefix.length > 0) {
    try {
      const canonicalPrefix = NodeFS.realpathSync.native(existingPrefix);
      if (isUncOrNetworkPath(canonicalPrefix)) return { kind: "denied" };
      canonical = appendMissingSuffix(canonicalPrefix, resolved.slice(existingPrefix.length));
    } catch (nativeErr) {
      const nativeCode = getErrnoCode(nativeErr);
      if (nativeCode === "ENOENT" || nativeCode === "ENOTDIR") {
        return { kind: "missing", path: resolved };
      }
      if (isUnreadableFsCode(nativeCode)) return { kind: "unreadable", path: resolved };
      return { kind: "denied" };
    }
  }
  if (isUncOrNetworkPath(canonical)) return { kind: "denied" };
  return {
    kind: "resolved",
    path: canonical,
    existed: existingPrefix === resolved,
    sawMissing,
    sawNonDir,
    ascendedAfterMissing,
  };
};

export const canonicalizeWithExistingAncestor = (targetPath: string): string | null => {
  const resolved = resolvePhysicalPath(targetPath);
  return resolved.kind === "resolved" &&
    !resolved.sawNonDir &&
    !(resolved.sawMissing && resolved.ascendedAfterMissing) &&
    !isUncOrNetworkPath(resolved.path)
    ? resolved.path
    : null;
};

/** Host-FS canonical containment check (symlinks and `..` resolved in filesystem order). */
export const isRealPathWithinRoot = (candidatePath: string, rootPath: string): boolean => {
  // Reject UNC/network paths before any filesystem call; on Windows, touching one authenticates to the share.
  if (isUncOrNetworkPath(candidatePath) || isUncOrNetworkPath(rootPath)) return false;
  const canonicalCandidate = canonicalizeWithExistingAncestor(candidatePath);
  if (canonicalCandidate === null || isUncOrNetworkPath(canonicalCandidate)) return false;
  const canonicalRoot = canonicalizeWithExistingAncestor(rootPath);
  if (canonicalRoot === null || isUncOrNetworkPath(canonicalRoot)) return false;
  return isPathWithinRoot(canonicalCandidate, canonicalRoot);
};

export const resolveExistingLocalPath = (filePath: string): LocalPathResolution => {
  const resolved = resolvePhysicalPath(filePath);
  if (resolved.kind === "missing") return { kind: "missing" };
  if (resolved.kind !== "resolved") return { kind: "denied" };
  if (isUncOrNetworkPath(resolved.path)) return { kind: "denied" };
  if (resolved.sawMissing || resolved.sawNonDir || !resolved.existed) return { kind: "missing" };
  try {
    const info = NodeFS.lstatSync(resolved.path);
    if (info.isSymbolicLink()) return { kind: "denied" };
  } catch (lstatErr) {
    const lstatCode = getErrnoCode(lstatErr);
    return lstatCode === "ENOENT" || lstatCode === "ENOTDIR"
      ? { kind: "missing" }
      : { kind: "denied" };
  }
  return { kind: "found", path: resolved.path };
};

export const canonicalizeExistingLocalPath = (filePath: string): string | null => {
  const resolution = resolveExistingLocalPath(filePath);
  return resolution.kind === "found" ? resolution.path : null;
};

export type LocalPathScanResolution =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "missing"; readonly path: string }
  | { readonly kind: "loop"; readonly path: string }
  | { readonly kind: "unreadable"; readonly path: string }
  | { readonly kind: "denied" };

/**
 * Diagnostic variant of `resolveExistingLocalPath` for skill scanning: keeps the physical path
 * (following symlinks and `..` in filesystem order) even when resolution is missing or unreadable,
 * so callers can distinguish deleted targets from permission failures.
 */
export const resolveLocalPathForScan = (filePath: string): LocalPathScanResolution => {
  const resolved = resolvePhysicalPath(filePath);
  if (resolved.kind === "resolved") {
    if (isUncOrNetworkPath(resolved.path)) return { kind: "denied" };
    if (resolved.sawMissing || resolved.sawNonDir || !resolved.existed) {
      return { kind: "missing", path: resolved.path };
    }
    try {
      const info = NodeFS.lstatSync(resolved.path);
      if (info.isSymbolicLink()) return { kind: "loop", path: resolved.path };
    } catch (lstatErr) {
      const lstatCode = getErrnoCode(lstatErr);
      if (lstatCode === "ENOENT" || lstatCode === "ENOTDIR") {
        return { kind: "missing", path: resolved.path };
      }
      if (isUnreadableFsCode(lstatCode)) {
        return { kind: "unreadable", path: resolved.path };
      }
      return { kind: "denied" };
    }
    return { kind: "found", path: resolved.path };
  }
  return resolved;
};

export type EvaluatedRoomThreadPolicy =
  | {
      readonly kind: "unmanaged";
      readonly maxRuntimeMode: RuntimeMode | undefined;
      readonly organization: string | undefined;
    }
  | {
      readonly kind: "denied";
      readonly reason: "tombstoned" | "folder_not_allowed" | "legacy_room";
      readonly message: string;
    }
  | {
      readonly kind: "allowed";
      readonly maxRuntimeMode: RuntimeMode;
      readonly organization: string;
      readonly isReadOnlyOrZeroFolder: boolean;
    };

export const LEGACY_ROOM_ACCESS_MESSAGE =
  "This room is not bound to a project yet. Bind it to a project before continuing.";

/** User-facing denial for a tombstoned thread; legacy rooms prompt binding instead of member removal. */
export function threadAccessTombstoneMessage(
  threadId: ThreadId,
  access: {
    readonly kind?: "tombstoned" | undefined;
    readonly reason?: "legacy_room" | undefined;
    readonly instanceId?: RoomMemberInstanceId | undefined;
  },
): string {
  return access.reason === "legacy_room"
    ? LEGACY_ROOM_ACCESS_MESSAGE
    : `Thread ${threadId} belongs to removed room member ${access.instanceId}.`;
}

/**
 * Single authoritative room-thread policy evaluator shared by Orchestrator and RuntimePolicyV2.
 * Guarantees identical ceiling and revoked-folder semantics across dispatch, steering, queuing, and runtime resolution.
 */
export function evaluateRoomThreadAccessPolicy(input: {
  readonly access: ThreadAccessResolution;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly managedMaxRuntimeMode: RuntimeMode | undefined;
  readonly managedOrganization: string | undefined;
}): EvaluatedRoomThreadPolicy {
  const { access, threadId, projectId, managedMaxRuntimeMode, managedOrganization } = input;
  switch (access.kind) {
    case "unmanaged":
      return {
        kind: "unmanaged",
        maxRuntimeMode: managedMaxRuntimeMode,
        organization: managedOrganization,
      };
    case "tombstoned":
      return {
        kind: "denied",
        reason: access.reason === "legacy_room" ? "legacy_room" : "tombstoned",
        message: threadAccessTombstoneMessage(threadId, access),
      };
    case "active_room_member": {
      if (access.isScratchZeroFolder) {
        if (projectId !== access.boundProjectId) {
          return {
            kind: "denied",
            reason: "folder_not_allowed",
            message: `Zero-folder thread ${threadId} is bound to scratch project ${access.boundProjectId} and is not authorized for project ${projectId}.`,
          };
        }
      } else if (!access.allowedFolders.has(projectId)) {
        return {
          kind: "denied",
          reason: "folder_not_allowed",
          message: `Thread ${threadId} is bound to room ${access.roomId} and is not authorized for project ${projectId}.`,
        };
      }
      const folderAccess = access.allowedFolders.get(projectId);
      const isReadOnlyOrZeroFolder = access.isScratchZeroFolder || folderAccess !== "read-write";
      const maxRuntimeMode: RuntimeMode = isReadOnlyOrZeroFolder
        ? "approval-required"
        : memberThreadRuntimeCeiling(
            access.effectiveRuntimeModeCeiling,
            access.hostThreadRuntimeMode ?? "approval-required",
            managedMaxRuntimeMode,
          );
      return {
        kind: "allowed",
        maxRuntimeMode,
        organization: managedOrganization ?? `Room ${access.roomId}`,
        isReadOnlyOrZeroFolder,
      };
    }
    default: {
      const _exhaustive: never = access;
      return _exhaustive;
    }
  }
}

export const READ_ONLY_SANDBOX_POLICY = { type: "readOnly" } as const;
