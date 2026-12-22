// 职责：记住每个窗口最近一次快照的元素，让后续动作把元素序号解析回控件身份。
// 边界：内存缓存，由 DesktopScriptProvider 独占；不保存截图数据。
// 不变量：最多 32 份、最长 2 分钟；重读同一窗口会顶替旧快照而不占新名额，
//         所以一个会话反复轮询不会挤掉别的会话；明确指定窗口的查询绝不退回到同应用的其他窗口；
//         各会话的快照互不可见，因为元素序号只对读过那份快照的会话有意义。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { BridgeElement, BridgeSnapshot } from "./bridgeProtocol.ts";

const MAX_SNAPSHOTS = 32;
// Expire geometry hints before a delayed agent can act on stale positions.
const MAX_SNAPSHOT_AGE_MS = 2 * 60 * 1000;

export interface CachedSnapshot extends BridgeSnapshot {
  /** For elements a subtree read returned: the root of the latest read that returned them. */
  readonly subtreeReadRoots?: ReadonlyMap<number, number>;
  /** The next index a subtree read may assign, so dropped indexes are never reused. */
  readonly nextElementIndex?: number;
}

export interface WindowTarget {
  readonly session?: string | undefined;
  readonly windowId?: number | null | undefined;
  readonly windowIndex?: number | null | undefined;
}

const inSession = ({ session }: WindowTarget, keys: ReadonlyArray<string>) => {
  const namespace = session === undefined ? "default" : `session:${session}`;
  return keys.map((key) => `${namespace}\u0000${key}`);
};

function windowKeys(refs: ReadonlyArray<string>, target: WindowTarget): string[] {
  const { windowId, windowIndex } = target;
  return inSession(target, [
    ...(windowId == null
      ? []
      : [`#window-id:${windowId}`, ...refs.map((ref) => `${ref}#window:${windowId}`)]),
    ...(windowIndex == null ? [] : refs.map((ref) => `${ref}#window-index:${windowIndex}`)),
  ]);
}

function appRefs(query: string, snapshot: BridgeSnapshot | null): string[] {
  const app = snapshot?.app;
  return [
    query,
    app?.name,
    app?.bundleId,
    app?.bundleIdentifier,
    ...(app && app.pid > 0 ? [`pid:${app.pid}`, String(app.pid)] : []),
  ].flatMap((ref) => (ref ? [ref.toLowerCase()] : []));
}

export class SnapshotStore {
  private readonly byKey = new Map<string, CachedSnapshot>();
  private entries: Array<{
    readonly snapshot: CachedSnapshot;
    readonly keys: ReadonlyArray<string>;
    readonly createdAtMs: number;
  }> = [];

  remember(query: string, snapshot: CachedSnapshot, target: WindowTarget, nowMs: number): void {
    const cached = { ...snapshot, screenshotBase64: null };
    const refs = appRefs(query, snapshot);
    const keys = [
      ...inSession(target, refs),
      ...windowKeys(refs, {
        session: target.session,
        windowId: snapshot.windowId,
        windowIndex: target.windowIndex ?? snapshot.windowIndex,
      }),
    ];
    this.entries.push({ snapshot: cached, keys, createdAtMs: nowMs });
    for (const key of keys) this.byKey.set(key, cached);
    // A read that took over every alias of an older one replaces it.
    this.entries = this.entries.filter(({ snapshot, keys }) =>
      keys.some((key) => this.byKey.get(key) === snapshot),
    );
    this.prune(nowMs);
  }

  current(app: string, target: WindowTarget, nowMs: number): CachedSnapshot | null {
    this.prune(nowMs);
    const refs = [app.toLowerCase()];
    const targeted = target.windowId != null || target.windowIndex != null;
    for (const key of targeted ? windowKeys(refs, target) : inSession(target, refs)) {
      const cached = this.byKey.get(key);
      if (cached) return cached;
    }
    return null;
  }

  forgetWindow(query: string, target: WindowTarget, snapshot: BridgeSnapshot | null): void {
    for (const key of windowKeys(appRefs(query, snapshot), target)) this.byKey.delete(key);
  }

  private prune(nowMs: number): void {
    for (;;) {
      const oldest = this.entries[0];
      if (
        !oldest ||
        (this.entries.length <= MAX_SNAPSHOTS && nowMs - oldest.createdAtMs <= MAX_SNAPSHOT_AGE_MS)
      ) {
        return;
      }
      this.entries.shift();
      for (const key of oldest.keys) {
        // A newer snapshot may have taken this alias over.
        if (this.byKey.get(key) === oldest.snapshot) this.byKey.delete(key);
      }
    }
  }
}

export function findElement(
  snapshot: BridgeSnapshot | null,
  index: number,
): BridgeElement | undefined {
  return snapshot?.elements?.find((element) => element.index === index);
}
