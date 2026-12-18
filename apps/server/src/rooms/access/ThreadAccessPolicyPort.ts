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

/**
 * Resolves symlinks (including dangling symlinks pointing outside the root) up to MAX_SYMLINK_HOPS.
 * Returns null (fail-closed) on symlink loops, EACCES, or any non-ENOENT filesystem error.
 */
const canonicalizeWithExistingAncestor = (targetPath: string): string | null => {
  let probe = NodePath.resolve(targetPath);
  let suffix: Array<string> = [];
  let hops = 0;

  while (true) {
    try {
      const real = NodeFS.realpathSync(probe);
      return suffix.length === 0 ? real : NodePath.join(real, ...suffix.toReversed());
    } catch (realErr) {
      const realCode = getErrnoCode(realErr);
      if (realCode === "ELOOP" || realCode === "EACCES" || realCode === "EPERM") {
        return null;
      }
      let lstat: NodeFS.Stats | undefined;
      try {
        lstat = NodeFS.lstatSync(probe);
      } catch (lstatErr) {
        const lstatCode = getErrnoCode(lstatErr);
        if (lstatCode !== "ENOENT") {
          return null;
        }
        const parent = NodePath.dirname(probe);
        if (parent === probe) {
          return suffix.length === 0 ? probe : NodePath.join(probe, ...suffix.toReversed());
        }
        suffix.push(NodePath.basename(probe));
        probe = parent;
        continue;
      }

      if (lstat.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          return null;
        }
        let linkTarget: string;
        try {
          linkTarget = NodeFS.readlinkSync(probe);
        } catch {
          return null;
        }
        const resolvedTarget = NodePath.resolve(NodePath.dirname(probe), linkTarget);
        probe =
          suffix.length === 0
            ? resolvedTarget
            : NodePath.resolve(resolvedTarget, ...suffix.toReversed());
        suffix = [];
        continue;
      }

      // Entry exists and is not a symlink, yet realpathSync failed (e.g., permission error on ancestor).
      return null;
    }
  }
};

/** Host-FS symlink-safe containment check combining lexical and realpath ancestor verification. */
export const isRealPathWithinRoot = (candidatePath: string, rootPath: string): boolean => {
  if (!isPathWithinRoot(candidatePath, rootPath)) return false;
  const canonicalCandidate = canonicalizeWithExistingAncestor(candidatePath);
  const canonicalRoot = canonicalizeWithExistingAncestor(rootPath);
  if (canonicalCandidate === null || canonicalRoot === null) return false;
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
