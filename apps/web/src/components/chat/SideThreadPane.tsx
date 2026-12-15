import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@n9tools/client-runtime/environment";
import { sideThreadKindOf } from "@n9tools/client-runtime/side-thread";
import { formatSubagentDisplayTitle } from "@n9tools/client-runtime/state/subagent-display";
import { selectLatestSubagentsByChildThread } from "@n9tools/client-runtime/state/thread-relationships";
import { threadErrorText } from "@n9tools/client-runtime/state/threads";
import {
  normalizeSubagentStatus,
  reconcileProjectedSubagentWithShell,
} from "@n9tools/client-runtime/state/thread-subagents";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  isOrchestrationV2WorkActive,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { threadContextRecord } from "@n9tools/shared/composerContextReferences";
import { deriveSubagentElapsedMs } from "@n9tools/shared/orchestrationTiming";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ArrowUpRightIcon, SquareIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useClosedViewStore } from "../../closedViewStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useClientSettings } from "../../hooks/useSettings";
import { releaseComposerDraftUploads } from "../../lib/composerDraftUploads";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { readLocalApi } from "../../localApi";
import {
  hostRightPanel,
  rightPanelHostRef,
  selectThreadRightPanelState,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQueryData } from "../../state/query";
import { roomEnvironment } from "../rooms/roomAtoms";
import { useEnvironmentProviders } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import {
  environmentThreadStateAtom,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { useOpenThreadFamily, useThreadLoadFailure } from "../ThreadRouteView";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import { textDirection } from "../../textDirection";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { BackgroundThreadContext } from "./backgroundThread";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { closeThreadFindIn } from "./threadFindStore";
import {
  projectionToTimingSource,
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
} from "./threadSubagentsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function SubagentPaneHeader(props: {
  readonly title: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly backLabel?: string | undefined;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const backLabel = props.backLabel ?? gt`Back to subagents`;
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2">
      {props.onBackToSubagents ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={backLabel}
              onClick={props.onBackToSubagents}
            >
              <ArrowLeftIcon />
            </Button>
          }
          label={backLabel}
          side="bottom"
        />
      ) : null}
      {props.leading}
      <h2
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
        dir={textDirection(props.title)}
      >
        {props.title}
      </h2>
      {props.trailing}
      {props.onOpenInMainView ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open in main view`}
              onClick={props.onOpenInMainView}
            >
              <ArrowUpRightIcon />
            </Button>
          }
          label={gt`Open in main view`}
          side="bottom"
        />
      ) : null}
      {props.onClose ? (
        <Button variant="ghost-muted" size="icon-xs" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A side chat or a subagent as a tab: the thread's own chat, which decides its bottom, the
 * composer or the read-only bar, as it does on the main screen.
 */
export default function SideThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly parentRef: ScopedThreadRef;
  readonly surface: ThreadSurface;
  readonly parentPanel: SideChatParentPanel;
  readonly onClose: () => void;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
}) {
  const { parentRef, surface } = props;
  const { threadId } = surface;
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(parentRef.environmentId, threadId);
  const refreshThread = useAtomRefresh(
    environmentThreadStateAtom(parentRef.environmentId, threadId),
  );
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- registers the parent panel as host in the panel store, and closes this side chat's find with its pane
  useEffect(() => {
    // A popped-out thread is not shown here, so its panel actions stay its own.
    if (poppedOut) return;
    const ref = scopeThreadRef(parentRef.environmentId, threadId);
    const unhost = hostRightPanel(ref, parentRef);
    return () => {
      unhost();
      // Crossing the sheet breakpoint remounts the pane in the same commit, which re-hosts it.
      queueMicrotask(() => {
        if (rightPanelHostRef(ref) === ref) closeThreadFindIn(scopedThreadKey(ref));
      });
    };
  }, [parentRef, poppedOut, threadId]);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(parentRef.environmentId),
  );
  // The shell can leave an idle subagent out, so its own detail says whether it still exists.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? parentRef.environmentId : null,
    shell === null ? threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  const loadFailure = useThreadLoadFailure(
    shell === null ? threadRef : null,
    renderState,
    unlistedDetail.error,
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const providers = useEnvironmentProviders().get(parentRef.environmentId);
  const thread = shell ?? projection?.thread ?? null;
  // `EnvironmentThreadShell` omits `creationSource`; read the underlying wire shell or projection thread.
  const threadMeta = shell?.source ?? projection?.thread ?? null;
  const ownerParentId = thread?.lineage.parentThreadId ?? null;
  const ownerParentRef =
    ownerParentId !== null && ownerParentId !== threadId
      ? scopeThreadRef(parentRef.environmentId, ownerParentId)
      : parentRef;
  const ownerParentProjection = useQuietThreadProjection(ownerParentRef)?.projection;
  const panelHasT4BotsSurface = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(parentRef)).surfaces.some(
      (surface) => surface.kind === "t4-bots",
    ),
  );
  const panelHasSubagentsSurface = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(parentRef)).surfaces.some(
      (surface) => surface.kind === "subagents",
    ),
  );
  const sideThreadKind = sideThreadKindOf(threadMeta);
  const isSideChat = sideThreadKind === "side-chat";
  const isSubagent = sideThreadKind === "subagent" || sideThreadKind === "provider-subagent";
  const needsRoomMembership = !isSideChat && !isSubagent && !panelHasT4BotsSurface;
  const rooms = useEnvironmentQueryData(
    needsRoomMembership
      ? roomEnvironment.list({ environmentId: parentRef.environmentId, input: {} })
      : null,
  );
  const isRoomMemberThread =
    rooms?.rooms.some((summary) =>
      summary.members.some((member) => member.threadId === threadId),
    ) ?? false;
  const isT4BotsThread =
    threadMeta === null
      ? panelHasT4BotsSurface
      : !isSideChat && !isSubagent && (panelHasT4BotsSurface || isRoomMemberThread);
  const canOperate = useEnvironmentScope(parentRef.environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(parentRef.environmentId),
  );
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const [deleting, setDeleting] = useState(false);
  const [stopping, setStopping] = useState(false);
  // Closing an unused side chat deletes it, which would leave the link unreadable.
  const canAddToChat = shell !== null && shell.latestUserMessageAt !== null;
  const addToChat = () => {
    if (!canAddToChat) return;
    useComposerDraftStore
      .getState()
      .addThreadContexts(parentRef, [threadContextRecord(threadRef, shell.title)], {
        insertAtCaret: false,
      });
  };

  const deleteSideChat = async () => {
    if (!canOperate || shell === null || deleting) return;
    if (confirmThreadDelete) {
      const api = readLocalApi();
      if (!api) return;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          [
            gt`Delete side chat "${{ title: shell.title }}"?`,
            gt`This permanently clears its conversation history.`,
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    setDeleting(true);
    const result = await deleteThread({
      environmentId: parentRef.environmentId,
      input: { threadId },
    });
    setDeleting(false);
    if (result._tag === "Success") {
      releaseComposerDraftUploads(threadRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
      useRightPanelStore.getState().closeSurface(parentRef, surface.id);
      useClosedViewStore.getState().forget({ kind: "panel-tab", threadRef: parentRef, surface });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not delete the side chat`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const matchedSubagent = isSubagent
    ? selectLatestSubagentsByChildThread(ownerParentProjection?.subagents ?? []).get(threadId)
    : undefined;
  const timingSource = shell?.source ?? projectionToTimingSource(projection);
  const reconciledSubagent =
    matchedSubagent === undefined
      ? null
      : reconcileProjectedSubagentWithShell(matchedSubagent, timingSource);
  const subagentStatus = !isSubagent
    ? null
    : reconciledSubagent !== null
      ? normalizeSubagentStatus(reconciledSubagent.status)
      : timingSource !== null
        ? normalizeSubagentStatus(
            timingSource.activityRunStatus ??
              (timingSource.status === "queued" ? "pending" : timingSource.status),
          )
        : null;
  const subagentRunning = subagentStatus !== null && isOrchestrationV2WorkActive(subagentStatus);
  const subagentProviderInstanceId =
    thread?.modelSelection.instanceId ?? matchedSubagent?.providerInstanceId;
  const subagentProvider = providers?.find(
    (entry) => entry.instanceId === subagentProviderInstanceId,
  );
  const subagentDriver = subagentProvider?.driver ?? matchedSubagent?.driver;
  const stopTarget = !isSubagent
    ? null
    : resolvePanelSubagentStopTarget({
        subagent: matchedSubagent,
        childThreadId: threadId,
        childThread: threadMeta,
        active: subagentRunning,
        canOperate,
        canOperateWorkflow,
      });

  const stopSubagent = async () => {
    if (stopTarget === null || stopping) return;
    setStopping(true);
    const result =
      stopTarget.kind === "workflow"
        ? await stopWorkflowCommand({
            environmentId: parentRef.environmentId,
            input: stopTarget.input,
          })
        : await interruptTurn({ environmentId: parentRef.environmentId, input: stopTarget.input });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          stopTarget.kind === "workflow"
            ? gt`Could not stop workflow`
            : gt`Could not stop subagent`,
      });
    }
  };

  const subagentTiming =
    subagentStatus === null
      ? null
      : toSubagentElapsedInput({
          status: subagentStatus,
          startedAt:
            reconciledSubagent !== null
              ? reconciledSubagent.startedAt
              : (timingSource?.activityRunStartedAt ?? timingSource?.latestRunStartedAt ?? null),
          completedAt: subagentRunning
            ? null
            : reconciledSubagent !== null
              ? reconciledSubagent.completedAt
              : (timingSource?.latestRunCompletedAt ?? null),
        });
  const showSubagentElapsed =
    subagentTiming !== null && deriveSubagentElapsedMs(subagentTiming, 0) !== null;

  const title =
    thread === null
      ? isSideChat
        ? gt`Side chat`
        : isSubagent
          ? gt`Subagent`
          : gt`Thread`
      : isSideChat
        ? thread.title
        : isSubagent
          ? formatSubagentDisplayTitle(thread.title)
          : thread.title;
  const backToT4Bots = isT4BotsThread
    ? () => {
        const hostRef = rightPanelHostRef(parentRef);
        const store = useRightPanelStore.getState();
        const panel = selectThreadRightPanelState(store.byThreadKey, hostRef);
        if (panel.surfaces.some((current) => current.kind === "t4-bots")) {
          store.activateSurface(hostRef, "t4-bots");
        } else {
          store.open(hostRef, "t4-bots");
        }
      }
    : undefined;

  return (
    <div
      data-side-chat-pane={threadId}
      data-testid="side-thread-pane"
      className="flex h-full min-h-0 flex-col"
    >
      {isSideChat ? (
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3">
          <h2 className="min-w-0 flex-1 truncate text-xs font-medium" dir={textDirection(title)}>
            {title}
          </h2>
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                aria-disabled={!canAddToChat || undefined}
                onClick={addToChat}
              >
                <T>Add to chat</T>
              </Button>
            }
            label={
              canAddToChat
                ? gt`Adds this side chat to the main thread's next message.`
                : gt`Available after the first message.`
            }
            side="bottom"
          />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Delete side chat`}
            disabled={!canOperate || shell === null || deleting}
            onClick={() => void deleteSideChat()}
          >
            <Trash2Icon />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Close side chat`}
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </div>
      ) : (
        <SubagentPaneHeader
          title={title}
          backLabel={isT4BotsThread ? gt`Back to N9 Bots` : undefined}
          onBackToSubagents={
            isT4BotsThread
              ? backToT4Bots
              : isSubagent || (threadMeta === null && panelHasSubagentsSurface)
                ? props.onBackToSubagents
                : undefined
          }
          onOpenInMainView={thread !== null ? props.onOpenInMainView : undefined}
          onClose={props.onClose}
          leading={
            isSubagent ? (
              <ThreadRelationshipIcon
                driver={subagentDriver}
                provider={subagentProvider}
                status={subagentStatus}
              />
            ) : undefined
          }
          trailing={
            isSubagent ? (
              <>
                {subagentStatus !== null ? (
                  <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                    <span
                      className={
                        subagentRunning
                          ? "text-info"
                          : subagentStatus === "failed"
                            ? "text-destructive"
                            : undefined
                      }
                    >
                      {threadRelationshipStatusLabel(subagentStatus, m)}
                    </span>
                    {showSubagentElapsed && subagentTiming !== null ? (
                      <>
                        <span aria-hidden>·</span>
                        <AgentElapsed agent={subagentTiming} compact />
                      </>
                    ) : null}
                  </span>
                ) : null}
                {stopTarget !== null ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        variant="ghost-muted"
                        size="icon-xs"
                        aria-label={
                          stopTarget.kind === "workflow"
                            ? gt`Stop entire workflow`
                            : gt`Stop subagent`
                        }
                        disabled={stopping}
                        onClick={() => void stopSubagent()}
                      >
                        {stopping ? (
                          <Spinner size="xs" />
                        ) : (
                          <SquareIcon className="size-3 fill-current text-destructive" />
                        )}
                      </Button>
                    }
                    label={
                      stopTarget.kind === "workflow" ? (
                        <T>Stop entire workflow</T>
                      ) : (
                        <T>Stop subagent</T>
                      )
                    }
                    side="bottom"
                  />
                ) : null}
              </>
            ) : undefined
          }
        />
      )}
      {renderState === "missing" ? (
        <p className="p-3 text-xs text-muted-foreground">
          {isSideChat ? (
            <T>This side chat was deleted.</T>
          ) : (
            <T>This thread is no longer available.</T>
          )}
        </p>
      ) : loadFailure !== null && thread === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <p role="alert" className="text-xs font-medium text-destructive">
            <T>Could not load this thread</T>
          </p>
          <p className="max-w-sm text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {threadErrorText(loadFailure, m)}
          </p>
          <Button size="sm" variant="outline" onClick={() => refreshThread()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : (renderState === "loading" || renderState === "failed") && thread === null ? (
        <div
          role="status"
          className="flex flex-1 items-center justify-center gap-2 p-6 text-xs text-muted-foreground"
        >
          <Spinner size="xs" aria-hidden="true" role={undefined} />
          <T>Loading thread…</T>
        </div>
      ) : poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={parentRef.environmentId}
              threadId={threadId}
              routeKind="server"
              embedded={props.parentPanel}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}
