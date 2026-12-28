// 职责：画布模式的整页：左栏素材与创意对话，右栏画布与时间轴；窄屏时二者切换显示。
// 边界：由外层对话视图懒加载；工作区随线程创建与关闭，导入失败的提示在这里给出。
// 不变量：换线程即换工作区，不会把一个线程的画板写进另一个；窄屏切换只隐藏，不卸载对话草稿或画布。
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@n9tools/contracts";
import { formatBytes } from "@n9tools/shared/formatBytes";
import { T, useGT } from "gt-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";

import { isEditableFocused } from "~/lib/editableFocus";
import { cn, isMacPlatform } from "~/lib/utils";

import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { CanvasAssets } from "./CanvasAssets";
import { CanvasAgentNote, CanvasChat } from "./CanvasChat";
import { type ImportFailure, MAX_ASSET_BYTES, MAX_MEDIA_PIXELS } from "./canvasImport";
import { CanvasStage } from "./CanvasStage";
import { canvasScope } from "./canvasStorage";
import { CanvasTimeline } from "./CanvasTimeline";
import { createCanvasWorkspace } from "./canvasWorkspaceStore";
import { useCanvasAgent } from "./useCanvasAgent";

interface CreativeCanvasViewProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadRef: ScopedThreadRef;
}

export function CreativeCanvasView(props: CreativeCanvasViewProps) {
  const scope = canvasScope(props.environmentId, props.projectId, props.threadRef);
  return <CanvasWorkspaceView key={`${scope.projectKey}\n${scope.threadKey}`} {...props} />;
}

function CanvasWorkspaceView({ environmentId, projectId, threadRef }: CreativeCanvasViewProps) {
  const gt = useGT();
  const [workspace] = useState(() =>
    createCanvasWorkspace(canvasScope(environmentId, projectId, threadRef)),
  );
  const [narrowPane, setNarrowPane] = useState<"canvas" | "chat">("canvas");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const status = useStore(workspace.store, (state) => state.status);
  const agentReachable = useCanvasAgent(threadRef, workspace);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- opens the board's browser storage while it is on screen, and writes what is pending when it leaves
  useEffect(
    () =>
      workspace.open({
        onSaveFailed: () =>
          toastManager.add({
            id: "canvas-save-failed",
            type: "error",
            title: gt`Could not save the canvas`,
            description: gt`Your last change is only on screen. Free up browser storage, then change something to save again.`,
          }),
      }),
    [workspace, gt],
  );

  const failureText = (reason: ImportFailure) => {
    switch (reason) {
      case "unsupported":
        return gt`Not an image or a video.`;
      case "too-large":
        return gt`Larger than ${{ limit: formatBytes(MAX_ASSET_BYTES) }}.`;
      case "too-many-pixels":
        return gt`Over ${{ limit: MAX_MEDIA_PIXELS / 1_000_000 }} megapixels, which could freeze the page.`;
      case "unreadable":
        return gt`This browser cannot open the file.`;
      case "no-space":
        return gt`Not enough browser storage. Delete assets you no longer need.`;
      case "not-saved":
        return gt`The browser could not save the file.`;
    }
  };
  const importFiles = async (files: ReadonlyArray<File>) => {
    if (files.length === 0) return;
    const failures = await workspace.importFiles(files);
    if (failures.length === 0) return;
    toastManager.add({
      type: "error",
      title: gt`Some files were not imported`,
      description: failures.map(({ name, reason }) => `${name}: ${failureText(reason)}`).join("\n"),
      data: { fullDescription: true },
    });
  };
  const pickFiles = () => fileInputRef.current?.click();

  const onPaneKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const mod = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    if (!mod || event.altKey || event.key.toLowerCase() !== "z") return;
    // A text field undoes its own typing.
    if (isEditableFocused(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) workspace.redo();
    else workspace.undo();
  };

  return (
    <div className="@container/canvas flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 justify-center border-b border-border p-2 @4xl/canvas:hidden">
        <ToggleGroup
          aria-label={gt`Canvas mode panes`}
          value={[narrowPane]}
          onValueChange={([value]) => {
            if (value === "canvas" || value === "chat") setNarrowPane(value);
          }}
        >
          <Toggle value="canvas">
            <T>Canvas</T>
          </Toggle>
          <Toggle value="chat">
            <T>Assets and chat</T>
          </Toggle>
        </ToggleGroup>
      </div>
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col border-border @4xl/canvas:flex @4xl/canvas:w-[30%] @4xl/canvas:min-w-104 @4xl/canvas:flex-none @4xl/canvas:border-r",
            narrowPane === "chat" ? "flex" : "hidden",
          )}
        >
          <CanvasAssets workspace={workspace} onImport={pickFiles} />
          <h2 className="shrink-0 px-4 pt-3 text-sm font-medium">
            <T>Creative chat with the agent</T>
          </h2>
          {agentReachable ? <CanvasAgentNote threadRef={threadRef} /> : null}
          <CanvasChat threadRef={threadRef} />
        </div>
        <div
          data-canvas-pane
          tabIndex={-1}
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col outline-none @4xl/canvas:flex",
            narrowPane === "canvas" ? "flex" : "hidden",
          )}
          onKeyDown={onPaneKeyDown}
        >
          {status === "ready" ? (
            <>
              <CanvasStage
                workspace={workspace}
                onImport={pickFiles}
                onDropFiles={(files) => void importFiles(files)}
              />
              <CanvasTimeline
                workspace={workspace}
                projectId={projectId}
                threadId={threadRef.threadId}
              />
            </>
          ) : status === "loading" ? (
            <div
              role="status"
              className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground"
            >
              <Spinner size="xs" aria-hidden="true" role={undefined} />
              <T>Loading the canvas…</T>
            </div>
          ) : (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>
                  <T>Could not open the canvas</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>This browser did not let N9 read its stored canvas. Nothing was changed.</T>
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" variant="outline" onClick={workspace.retry}>
                  <T>Retry</T>
                </Button>
              </EmptyContent>
            </Empty>
          )}
        </div>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        accept="image/*,video/*"
        aria-label={gt`Import images and videos`}
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          void importFiles(files);
        }}
      />
    </div>
  );
}
