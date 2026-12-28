// 职责：画布左栏的创意对话：把当前线程的真实对话与输入框嵌进来。
// 边界：直接复用 ChatView 的嵌入形态，不另存消息、草稿或运行状态。
// 不变量：外层对话视图仍负责线程级快捷键与右侧面板；差异在右侧面板打开，终端命令须回到编程模式运行。
import type { ScopedThreadRef } from "@n9tools/contracts";
import { T, useGT } from "gt-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useDiffPanelStore } from "../../diffPanelStore";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { toastManager } from "../ui/toast";

// These two read the canvas tools again before a turn; see `canvasOpen` in the server's adapters.
const DRIVERS_THAT_RELOAD_TOOLS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

/** What the agent can do with the board, and how much of the user's files it sees. */
export function CanvasAgentNote({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const shell = useQuietThreadShell(threadRef);
  const providers = useEnvironmentProviders().get(threadRef.environmentId);
  const driver = providers?.find(
    (provider) => provider.instanceId === shell?.modelSelection.instanceId,
  )?.driver;
  const mayMissTools =
    shell !== null &&
    shell.latestUserMessageAt !== null &&
    driver !== undefined &&
    !DRIVERS_THAT_RELOAD_TOOLS.has(driver);
  return (
    <p className="shrink-0 px-4 pt-1 text-xs text-muted-foreground">
      {mayMissTools ? (
        <T>
          This agent finds the canvas only if it was open when the thread started. If it cannot see
          the canvas, start a new thread with the canvas open.
        </T>
      ) : (
        <T>
          The agent can read and change this canvas. It sees names, sizes and lengths, not the
          files.
        </T>
      )}
    </p>
  );
}

export function CanvasChat({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const threadExists = useQuietThreadShell(threadRef) !== null;
  const draftExists = useComposerDraftStore(
    (store) => store.getDraftSessionByRef(threadRef) !== null,
  );
  const snapshotLoaded = useEnvironmentShellHasSnapshot(threadRef.environmentId);
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: (target) => {
      useDiffPanelStore.getState().selectToolCall(threadRef, target);
      useRightPanelStore.getState().open(threadRef, "diff");
    },
    runShellCommand: () => {
      toastManager.add({
        type: "info",
        title: gt`Switch to Coding to run this command in the terminal`,
      });
    },
  };
  if (!threadExists && !draftExists) {
    return (
      <p className="p-4 text-xs text-muted-foreground" role="status">
        {snapshotLoaded ? gt`This thread is no longer there.` : gt`Loading the thread…`}
      </p>
    );
  }
  return (
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            embedded={panel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}
