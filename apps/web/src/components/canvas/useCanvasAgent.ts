// 职责：画布显示期间向服务端登记本窗口，执行 Agent 的读取与修改并回执，改动后提示用户并给出撤销。
// 边界：画板规则在 canvasAgent；登记、选窗口与权限由服务端决定，这里只在有操作权限时登记。
// 不变量：同一请求只执行一次；画布隐藏或卸载时订阅随之结束，服务端即视为未打开。
import type { ScopedThreadRef } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, useGT } from "gt-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { canvasEnvironment } from "~/state/canvas";
import { useServerConfigs } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";

import { stackedThreadToast, toastManager } from "../ui/toast";
import type { CanvasWorkspace } from "./canvasWorkspaceStore";

/** Returns whether this window's canvas can be reached by the thread's agent. */
export function useCanvasAgent(threadRef: ScopedThreadRef, workspace: CanvasWorkspace): boolean {
  const gt = useGT();
  const view = useOwnerWindow();
  const { environmentId, threadId } = threadRef;
  const ready = useStore(workspace.store, (state) => state.status === "ready");
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.canvasAgentTools === true;
  const permitted = useAtomValue(canvasEnvironment.report.permissionAtom(environmentId));
  const reachable = supported && permitted;
  const request = useAtomValue(
    canvasEnvironment.agentRequests(reachable && ready ? threadRef : null),
  );
  const report = useAtomCommand(canvasEnvironment.report, { reportFailure: false });
  const handledRequestId = useRef<string | null>(null);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- carries out a request the server pushed to this window
  useEffect(() => {
    if (request === null || !AsyncResult.isSuccess(request)) return;
    const { requestId, runId, action } = request.value;
    if (handledRequestId.current === requestId) return;
    handledRequestId.current = requestId;
    const { outcome, changes: count, undo } = workspace.runForAgent(action, runId);
    void report({ environmentId, input: { type: "outcome", threadId, requestId, outcome } });
    if (count === undefined || undo === undefined) return;
    // One notice per run: a later edit replaces it, and its Undo takes back all of them.
    const id = `canvas-agent-edit:${runId ?? requestId}`;
    toastManager.add({
      id,
      ...stackedThreadToast({
        type: "info",
        title: gt`${plural({ count }, { one: "The agent made one change to the canvas", other: part`The agent made ${{ count }} changes to the canvas` })}`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            toastManager.close(id);
            if (undo()) return;
            toastManager.add({
              type: "info",
              title: gt`The canvas has changed since then`,
              description: gt`Use Undo on the canvas to go back one step at a time.`,
            });
          },
        },
      }),
    });
  }, [environmentId, gt, report, request, threadId, workspace]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tells the server which of several windows the person is using, from the window's own focus event
  useEffect(() => {
    if (!reachable) return;
    const onFocus = () => void report({ environmentId, input: { type: "active", threadId } });
    view.addEventListener("focus", onFocus);
    return () => view.removeEventListener("focus", onFocus);
  }, [environmentId, reachable, report, threadId, view]);

  return reachable;
}
