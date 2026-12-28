// 职责：项目素材列表：导入入口、缩略图、占用空间、在画布上定位，以及确认后删除并释放空间。
// 边界：只调用工作区；导入文件的选择与失败提示由父组件负责。
// 不变量：删除前说明会释放多少空间且不能撤销；删除失败时素材保留并提示。
import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useStore } from "zustand";

import { formatBytes } from "@n9tools/shared/formatBytes";
import { requestConfirmDialog } from "~/confirmDialog";
import { useOwnerWindow } from "~/lib/ownerWindow";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { CanvasThumbnail } from "./CanvasStage";
import type { StoredCanvasAsset } from "./canvasStorage";
import type { CanvasWorkspace } from "./canvasWorkspaceStore";

export function CanvasAssets(props: {
  readonly workspace: CanvasWorkspace;
  readonly onImport: () => void;
}) {
  const { workspace } = props;
  const gt = useGT();
  const view = useOwnerWindow();
  const assets = useStore(workspace.store, (state) => state.assets);
  const importing = useStore(workspace.store, (state) => state.importing);
  const ready = useStore(workspace.store, (state) => state.status === "ready");
  const totalBytes = assets.reduce((sum, asset) => sum + asset.byteSize, 0);

  const deleteAsset = async (asset: StoredCanvasAsset) => {
    const confirmed = await requestConfirmDialog(
      gt`Delete "${{ name: asset.name }}"?
This frees ${{ size: formatBytes(asset.byteSize) }} in this browser and cannot be undone. Threads in this project that use it will show a missing file.`,
      { variant: "destructive" },
      view,
    );
    if (confirmed !== true) return;
    if (!(await workspace.deleteAsset(asset.id))) {
      toastManager.add({ type: "error", title: gt`Could not delete ${{ name: asset.name }}` });
    }
  };

  return (
    <section
      aria-label={gt`Project assets`}
      className="flex max-h-2/5 shrink-0 flex-col gap-2 border-b border-border px-4 py-3"
    >
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium">
          <T>Project assets</T>
        </h2>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums">
          {assets.length === 0 ? null : formatBytes(totalBytes)}
        </span>
        <Button size="sm" variant="outline" disabled={!ready || importing} onClick={props.onImport}>
          {importing ? <Spinner size="xs" /> : <PlusIcon />}
          <T>Import</T>
        </Button>
      </div>
      {assets.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>Images and videos you import are kept in this browser.</T>
        </p>
      ) : (
        <ul className="-mx-1 grid min-h-0 grid-cols-3 gap-2 overflow-y-auto p-1">
          {assets.map((asset) => (
            <li key={asset.id} className="group relative min-w-0">
              <button
                type="button"
                aria-label={gt`Show ${{ name: asset.name }} on the canvas`}
                className="flex w-full cursor-pointer flex-col gap-1 rounded-lg border border-border bg-card p-1.5 text-start text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={() => workspace.showAsset(asset.id)}
              >
                <span className="flex aspect-video w-full">
                  <CanvasThumbnail asset={asset} missing={asset.fileMissing} />
                </span>
                <span className="w-full truncate">{asset.name}</span>
              </button>
              <span className="absolute top-1 right-1 rounded-sm bg-card opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                <Button
                  size="icon-micro"
                  variant="ghost-destructive"
                  aria-label={gt`Delete ${{ name: asset.name }}`}
                  onClick={() => void deleteAsset(asset)}
                >
                  <Trash2Icon />
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
