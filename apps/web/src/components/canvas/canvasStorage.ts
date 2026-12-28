// 职责：画布素材（原文件与缩略图）和每个线程画板的浏览器本地存取，并在写入后通知其他标签页。
// 边界：只碰自己的 IndexedDB 库；不解码媒体、不决定画板内容，也不向服务端发送任何数据。
// 不变量：素材的信息与文件同在一条记录，写入或删除要么全成要么全无，删除后空间随事务释放；
//         素材按项目归属，画板与视口按线程归属；文件读不出时只标记缺失，不影响其余素材。
import {
  type EnvironmentId,
  MediaCanvasAsset,
  MediaCanvasNode,
  TimelineClip,
} from "@n9tools/contracts";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@n9tools/client-runtime/environment";
import type { ProjectId, ScopedThreadRef } from "@n9tools/contracts";
import * as Schema from "effect/Schema";

const DATABASE_NAME = "n9code:media-canvas";
const DATABASE_VERSION = 1;
const ASSET_STORE = "assets";
const BOARD_STORE = "boards";
const VIEWPORT_STORE = "viewports";
const CHANGES_CHANNEL = "n9code:media-canvas";

const CanvasAsset = Schema.Struct({
  ...MediaCanvasAsset.fields,
  /** A small data URL, so 200 cards never decode 200 full-size files. */
  thumbnail: Schema.String,
  addedAt: Schema.Finite,
});
type CanvasAsset = typeof CanvasAsset.Type;

/** An asset whose file could not be read back still has its name and thumbnail. */
export type StoredCanvasAsset = CanvasAsset & { readonly fileMissing: boolean };

const CanvasBoard = Schema.Struct({
  nodes: Schema.Array(MediaCanvasNode),
  clips: Schema.Array(TimelineClip),
});
export type CanvasBoard = typeof CanvasBoard.Type;

const CanvasViewport = Schema.Struct({ x: Schema.Finite, y: Schema.Finite, zoom: Schema.Finite });
export type CanvasViewport = typeof CanvasViewport.Type;

const decodeAsset = Schema.decodeUnknownSync(CanvasAsset);
const decodeBoard = Schema.decodeUnknownSync(CanvasBoard);
const isViewport = Schema.is(CanvasViewport);

export interface CanvasScope {
  readonly projectKey: string;
  readonly threadKey: string;
}

export function canvasScope(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadRef: ScopedThreadRef,
): CanvasScope {
  return {
    projectKey: scopedProjectKey(scopeProjectRef(environmentId, projectId)),
    threadKey: scopedThreadKey(threadRef),
  };
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      for (const name of [ASSET_STORE, BOARD_STORE, VIEWPORT_STORE]) {
        request.result.createObjectStore(name);
      }
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        database = undefined;
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", () => {
        forget();
        db.close();
      });
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
  }));
}

async function withStore<A>(
  name: string,
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A>,
): Promise<A> {
  const db = await openDatabase();
  return new Promise<A>((resolve, reject) => {
    const transaction = db.transaction(name, mode);
    const request = use(transaction.objectStore(name));
    transaction.addEventListener("complete", () => resolve(request.result));
    transaction.addEventListener("abort", () => reject(transaction.error ?? request.error));
  });
}

type CanvasChange =
  | { readonly kind: "assets"; readonly projectKey: string }
  | { readonly kind: "board"; readonly threadKey: string };

export function openCanvasStorage(
  scope: CanvasScope,
  onChange: (kind: "assets" | "board") => void,
) {
  const channel = new BroadcastChannel(CHANGES_CHANNEL);
  channel.addEventListener("message", (event: MessageEvent<CanvasChange>) => {
    const change = event.data;
    if (change.kind === "assets" && change.projectKey === scope.projectKey) onChange("assets");
    if (change.kind === "board" && change.threadKey === scope.threadKey) onChange("board");
  });
  let closed = false;
  const announce = (change: CanvasChange) => {
    // The last save of a view that is going away still has to reach the other tabs.
    const target = closed ? new BroadcastChannel(CHANGES_CHANNEL) : channel;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel only reaches this origin and takes no target
    target.postMessage(change);
    if (closed) target.close();
  };
  const assetsChanged = { kind: "assets", projectKey: scope.projectKey } as const;

  return {
    async loadAssets(): Promise<ReadonlyArray<StoredCanvasAsset>> {
      // An array key sorts after every string, so this range is the project's whole prefix.
      const range = IDBKeyRange.bound([scope.projectKey], [scope.projectKey, []]);
      const keys = await withStore(ASSET_STORE, "readonly", (store) => store.getAllKeys(range));
      // One read each, so a record the browser cannot return does not fail the others.
      const assets = await Promise.all(
        keys.map((key) =>
          readAssetRecord(String((key as ReadonlyArray<IDBValidKey>)[1]), () =>
            withStore(ASSET_STORE, "readonly", (store) => store.get(key)),
          ),
        ),
      );
      return assets.toSorted((a, b) => a.addedAt - b.addedAt);
    },
    async putAsset(asset: CanvasAsset, file: Blob): Promise<void> {
      await withStore(ASSET_STORE, "readwrite", (store) =>
        store.put({ asset, file }, [scope.projectKey, asset.id]),
      );
      announce(assetsChanged);
    },
    async deleteAsset(assetId: string): Promise<void> {
      await withStore(ASSET_STORE, "readwrite", (store) =>
        store.delete([scope.projectKey, assetId]),
      );
      announce(assetsChanged);
    },
    async loadBoard(): Promise<CanvasBoard> {
      const board: unknown = await withStore(BOARD_STORE, "readonly", (store) =>
        store.get(scope.threadKey),
      );
      return board === undefined ? { nodes: [], clips: [] } : decodeBoard(board);
    },
    async saveBoard(board: CanvasBoard): Promise<void> {
      await withStore(BOARD_STORE, "readwrite", (store) => store.put(board, scope.threadKey));
      announce({ kind: "board", threadKey: scope.threadKey });
    },
    async loadViewport(): Promise<CanvasViewport | null> {
      const viewport: unknown = await withStore(VIEWPORT_STORE, "readonly", (store) =>
        store.get(scope.threadKey),
      );
      return isViewport(viewport) ? viewport : null;
    },
    async saveViewport(viewport: CanvasViewport): Promise<void> {
      await withStore(VIEWPORT_STORE, "readwrite", (store) => store.put(viewport, scope.threadKey));
    },
    close() {
      closed = true;
      channel.close();
    },
  };
}

export type CanvasStorage = ReturnType<typeof openCanvasStorage>;

/**
 * One stored asset. A damaged record is listed as missing rather than left out, so its space can
 * still be seen and freed, and the rest of the board opens.
 */
export async function readAssetRecord(
  id: string,
  read: () => Promise<unknown>,
): Promise<StoredCanvasAsset> {
  const record: unknown = await read().catch(() => undefined);
  const { asset, file } = (record ?? {}) as { readonly asset?: unknown; readonly file?: unknown };
  try {
    return { ...decodeAsset(asset), fileMissing: !(await isReadable(file)) };
  } catch {
    return {
      id,
      kind: "image",
      name: id,
      mimeType: "application/octet-stream",
      byteSize: file instanceof Blob ? Math.max(1, file.size) : 1,
      width: 1,
      height: 1,
      durationMs: null,
      thumbnail: "",
      addedAt: 0,
      fileMissing: true,
    };
  }
}

/** The record can outlive its bytes when the browser or a cleaner drops the file on disk. */
async function isReadable(file: unknown): Promise<boolean> {
  if (!(file instanceof Blob)) return false;
  return file
    .slice(0, 1)
    .arrayBuffer()
    .then(
      (bytes) => bytes.byteLength > 0,
      () => false,
    );
}

/** Keeps a tenth of the quota free: N9's own caches share it. Unknown quotas are left to the write. */
export async function hasRoomFor(bytes: number): Promise<boolean> {
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
  if (estimate?.quota === undefined || estimate.usage === undefined) return true;
  return estimate.usage + bytes <= estimate.quota * 0.9;
}

/** Asks the browser not to evict this site's data when the disk runs low. */
export async function keepCanvasStorage(): Promise<void> {
  await navigator.storage?.persist?.().catch(() => false);
}
