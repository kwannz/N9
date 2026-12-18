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
      /** Per-thread isolated scratch root for 0-folder members; required to validate non-null worktreePath. */
      readonly scratchDir?: string;
      readonly allowMcp: boolean;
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

/**
 * Resolves the deepest existing ancestor via realpathSync so symlinks on the host filesystem cannot
 * escape an authorized root, while still supporting not-yet-created virtual paths in unit tests.
 */
const canonicalizeWithExistingAncestor = (targetPath: string): string => {
  const resolved = NodePath.resolve(targetPath);
  let probe = resolved;
  const suffix: Array<string> = [];
  while (true) {
    try {
      const real = NodeFS.realpathSync(probe);
      return suffix.length === 0 ? real : NodePath.join(real, ...suffix.reverse());
    } catch {
      const parent = NodePath.dirname(probe);
      if (parent === probe) return resolved;
      suffix.push(NodePath.basename(probe));
      probe = parent;
    }
  }
};

/** Host-FS symlink-safe containment check combining lexical and realpath ancestor verification. */
export const isRealPathWithinRoot = (candidatePath: string, rootPath: string): boolean => {
  if (!isPathWithinRoot(candidatePath, rootPath)) return false;
  return isPathWithinRoot(
    canonicalizeWithExistingAncestor(candidatePath),
    canonicalizeWithExistingAncestor(rootPath),
  );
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
      if (!access.isScratchZeroFolder && !access.allowedFolders.has(projectId)) {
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
