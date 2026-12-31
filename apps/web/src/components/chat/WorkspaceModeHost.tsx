// 职责：把一个线程的编程视图与画布装进同一处，按记住的模式显示其中一个。
// 边界：由 ThreadRouteView 包在 ChatView 外面；弹出窗口与侧聊不经过这里，始终是编程视图。
// 不变量：同一时刻只有一份对话是活的。画布只换掉 ChatView 的对话区，顶栏、终端与右侧面板照常；待审批与提问在其他模式里也有提示。
import type { ProjectId, ScopedThreadRef } from "@n9tools/contracts";
import { T } from "gt-react";
import { useEffect, useState, type ReactElement } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { Button } from "../ui/button";
import { ConversationReturnContext, ConversationStageContext } from "./backgroundThread";
import {
  setThreadWorkspaceMode,
  useThreadProjectId,
  useThreadWorkspace,
} from "./workspaceModeStore";

type RenderCanvas = (threadRef: ScopedThreadRef, projectId: ProjectId) => ReactElement;
let loadedCanvas: RenderCanvas | null = null;
const loadCanvas = () =>
  import("../canvas/CreativeCanvasView").then(({ CreativeCanvasView }): RenderCanvas => {
    loadedCanvas = (threadRef, projectId) => (
      <CreativeCanvasView
        environmentId={threadRef.environmentId}
        projectId={projectId}
        threadRef={threadRef}
      />
    );
    return loadedCanvas;
  });

/**
 * Not `lazy`: the canvas holds a chat, React can delay committing a suspended tree, and Tiptap
 * destroys an editor that is not committed right after its first render.
 */
function useCanvas(wanted: boolean): RenderCanvas | null {
  const [canvas, setCanvas] = useState<RenderCanvas | null>(() => loadedCanvas);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- loads the canvas chunk the first time it is shown
  useEffect(() => {
    if (!wanted || canvas !== null) return;
    let current = true;
    loadCanvas().then(
      (render) => {
        if (current) setCanvas(() => render);
      },
      (error: unknown) => {
        // The route's error boundary offers the reload, as it does for a lazy chunk.
        if (current)
          setCanvas(() => {
            throw error;
          });
      },
    );
    return () => {
      current = false;
    };
  }, [canvas, wanted]);
  return canvas;
}

export function WorkspaceModeHost({
  threadRef,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The thread's ChatView. */
  readonly children: ReactElement;
}) {
  const { mode } = useThreadWorkspace(threadRef);
  const projectId = useThreadProjectId(threadRef);
  const coding = mode === "coding";
  const renderCanvas = useCanvas(mode === "canvas");
  const [returns, setReturns] = useState({ count: 0, coding });
  if (returns.coding !== coding)
    setReturns({ count: coding ? returns.count + 1 : returns.count, coding });
  const stage =
    mode === "canvas" ? (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <PendingRequestNotice threadRef={threadRef} />
        {projectId === null ? (
          <p className="m-auto p-8 text-center text-muted-foreground text-sm">
            <T>Pick a project for this thread to use the canvas.</T>
          </p>
        ) : (
          renderCanvas?.(threadRef, projectId)
        )}
      </div>
    ) : null;
  return (
    <ConversationReturnContext value={returns.count}>
      <ConversationStageContext value={stage}>{children}</ConversationStageContext>
    </ConversationReturnContext>
  );
}

function PendingRequestNotice({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const shell = useQuietThreadShell(threadRef);
  const approval =
    shell?.hasPendingApprovals === true || shell?.pendingSubagentRequest === "approval";
  const input =
    shell?.hasPendingUserInput === true || shell?.pendingSubagentRequest === "user_input";
  if (!approval && !input) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-warning/40 bg-warning/10 px-4 py-1.5 text-sm"
    >
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
      <span className="min-w-0 flex-1 truncate">
        {approval ? (
          <T>The agent in this thread is waiting for your approval.</T>
        ) : (
          <T>The agent in this thread is waiting for your answer.</T>
        )}
      </span>
      <Button
        size="compact"
        variant="outline"
        onClick={() => setThreadWorkspaceMode(threadRef, "coding")}
      >
        <T>Open conversation</T>
      </Button>
    </div>
  );
}
