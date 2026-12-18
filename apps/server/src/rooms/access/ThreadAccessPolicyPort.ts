// 职责：定义无持久化耦合的 ThreadAccessPolicyPort 上下文端口与统一策略求值纯函数，供 Orchestrator 与 RuntimePolicyV2 共享强制边界。
// 边界：纯 Context.Reference、路径包含校验与策略求值，不依赖 SqlClient 或 rooms 表；默认值为 undefined（未挂载时对普通非 Room 线程零影响）。
// 不变量：tombstoned 与未授权 projectId 一律 fail-closed 拒绝；0-folder 或 read-only 挂载强制上限 approval-required；worktreePath 必须严格位于授权根目录内。
// oxlint-disable effecttsgo/node-builtin-import -- Pure path normalization and realpath containment checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  ProjectId,
  RoomFolderAccessMode,
  RoomId,
  RoomMemberInstanceId,
  RuntimeMode,
  ThreadId,
} from "@n9tools/contracts";
import { isNetworkPath } from "@n9tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { minRuntimeMode } from "../memberUpgrade.ts";

export type ThreadAccessResolution =
  | { readonly kind: "unmanaged" }
  | {
      readonly kind: "tombstoned";
      readonly roomId: RoomId;
      readonly instanceId: RoomMemberInstanceId;
    }
  | {
      readonly kind: "active_room_member";
      readonly roomId: RoomId;
      readonly instanceId: RoomMemberInstanceId;
      readonly effectiveRuntimeModeCeiling: RuntimeMode;
      readonly allowedFolders: ReadonlyMap<ProjectId, RoomFolderAccessMode>;
      readonly isScratchZeroFolder: boolean;
      /** Exact projectId bound to this thread row (enforced for 0-folder scratch threads). */
      readonly boundProjectId: ProjectId;
      /** Per-thread isolated scratch root for 0-folder members; required to validate non-null worktreePath. */
      readonly scratchDir?: string;
      readonly allowMcp: boolean;
      readonly allowedTools?: ReadonlyArray<string> | null;
    };

export interface ThreadAccessPolicyPortShape {
  readonly resolveThreadAccess: (threadId: ThreadId) => Effect.Effect<ThreadAccessResolution>;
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

const getErrnoCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error
    ? typeof (error as { readonly code?: unknown }).code === "string"
      ? (error as { readonly code: string }).code
      : undefined
    : undefined;

const splitAbsolutePath = (input: string) => {
  const parsed = NodePath.parse(input);
  const separator = NodePath.sep === "\\" ? /[\\/]+/ : /\/+/;
  return {
    root: parsed.root,
    components: input
      .slice(parsed.root.length)
      .split(separator)
      .filter((component) => component.length > 0),
  };
};

const joinPhysical = (base: string, component: string) =>
  base.endsWith(NodePath.sep) ? `${base}${component}` : `${base}${NodePath.sep}${component}`;

const parentPhysical = (value: string, root: string) => {
  const parent = NodePath.dirname(value);
  return parent.length === 0 || parent === value ? root : parent;
};

/**
 * Resolves symlinks and `..` in filesystem order (including dangling symlinks) up to
 * MAX_SYMLINK_HOPS. Never lexically resolves `..` before following a symlink, because a path
 * like `root/outside-link/../outside/secret.png` opens outside the root when the OS resolves it.
 * Returns null (fail-closed) on symlink loops, EACCES, or any non-ENOENT filesystem error.
 */
const canonicalizeWithExistingAncestor = (targetPath: string): string | null => {
  // Existing paths: let the OS resolve symlinks and `..` directly.
  try {
    return NodeFS.realpathSync.native(targetPath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ELOOP" || code === "EACCES" || code === "EPERM") return null;
  }

  // Missing tails (and dangling symlinks): resolve components left-to-right, following symlinks
  // genuinely and applying `..` to the physical path already resolved.
  const absolute = NodePath.isAbsolute(targetPath)
    ? targetPath
    : `${process.cwd()}${NodePath.sep}${targetPath}`;
  const initial = splitAbsolutePath(absolute);
  let root = initial.root;
  try {
    root = NodeFS.realpathSync.native(root);
  } catch {
    // Keep the lexical root when the root itself is unreadable.
  }
  let resolved = root;
  const pending = initial.components.toReversed();
  let hops = 0;

  while (pending.length > 0) {
    const component = pending.pop()!;
    if (component === "." || component === "") continue;
    if (component === "..") {
      resolved = parentPhysical(resolved, root);
      continue;
    }
    const candidate = joinPhysical(resolved, component);
    let real: string;
    try {
      real = NodeFS.realpathSync.native(candidate);
    } catch (realErr) {
      const realCode = getErrnoCode(realErr);
      if (realCode === "ELOOP" || realCode === "EACCES" || realCode === "EPERM") return null;
      if (realCode !== "ENOENT" && realCode !== "ENOTDIR") return null;
      let lstat: NodeFS.Stats | undefined;
      try {
        lstat = NodeFS.lstatSync(candidate);
      } catch (lstatErr) {
        const lstatCode = getErrnoCode(lstatErr);
        if (lstatCode === "ENOENT") {
          // Nothing deeper can be a symlink until a later `..` returns to an existing parent.
          resolved = candidate;
          continue;
        }
        return null;
      }
      if (!lstat.isSymbolicLink()) {
        // Entry exists and is not a symlink, yet realpathSync failed (e.g., permission error).
        return null;
      }
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return null;
      let linkTarget: string;
      try {
        linkTarget = NodeFS.readlinkSync(candidate);
      } catch {
        return null;
      }
      if (NodePath.isAbsolute(linkTarget)) {
        const targetPathParts = splitAbsolutePath(linkTarget);
        root = targetPathParts.root;
        try {
          root = NodeFS.realpathSync.native(root);
        } catch {
          // Keep the lexical root when the target root is unreadable.
        }
        resolved = root;
        for (let index = targetPathParts.components.length - 1; index >= 0; index--) {
          pending.push(targetPathParts.components[index]!);
        }
      } else {
        // Relative targets resolve against the physical parent already held in `resolved`.
        const targetComponents = splitAbsolutePath(linkTarget).components;
        for (let index = targetComponents.length - 1; index >= 0; index--) {
          pending.push(targetComponents[index]!);
        }
      }
      continue;
    }
    resolved = real;
  }
  return resolved;
};

/** Host-FS canonical containment check (symlinks and `..` resolved in filesystem order). */
export const isRealPathWithinRoot = (candidatePath: string, rootPath: string): boolean => {
  // Reject UNC/network paths before any filesystem call; on Windows, touching one authenticates to the share.
  if (isNetworkPath(candidatePath) || isNetworkPath(rootPath)) return false;
  const canonicalCandidate = canonicalizeWithExistingAncestor(candidatePath);
  if (canonicalCandidate === null) return false;
  const canonicalRoot = canonicalizeWithExistingAncestor(rootPath);
  if (canonicalRoot === null) return false;
  return isPathWithinRoot(canonicalCandidate, canonicalRoot);
};

export type EvaluatedRoomThreadPolicy =
  | {
      readonly kind: "unmanaged";
      readonly maxRuntimeMode: RuntimeMode | undefined;
      readonly organization: string | undefined;
    }
  | {
      readonly kind: "denied";
      readonly reason: "tombstoned" | "folder_not_allowed";
      readonly message: string;
    }
  | {
      readonly kind: "allowed";
      readonly maxRuntimeMode: RuntimeMode;
      readonly organization: string;
      readonly isReadOnlyOrZeroFolder: boolean;
    };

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
        reason: "tombstoned",
        message: `Thread ${threadId} belongs to removed room member ${access.instanceId}.`,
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
        : minRuntimeMode(access.effectiveRuntimeModeCeiling, managedMaxRuntimeMode);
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
