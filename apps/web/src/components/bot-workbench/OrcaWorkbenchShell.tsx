import { scopedThreadKey, scopeThreadRef } from "@n9tools/client-runtime/environment";
import { formatFilePathForClipboard } from "@n9tools/client-runtime/media-actions";
import { isPendingRoomThreadId } from "@n9tools/client-runtime/state/rooms";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/shell";
import {
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  MessageId,
  ProjectId,
  RoomId,
  roomProjectBinding,
  ThreadId,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { resolvePathLinkTarget } from "@n9tools/shared/fileLinks";
import { resolveTerminalSessionLabel } from "@n9tools/shared/terminalLabelsCopy";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { FolderIcon, PlayIcon, PlusIcon, SquareIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { isPreviewAvailableFor } from "../../browser/previewRuntime";
import { requestConfirmDialog } from "../../confirmDialog";
import { useDiffPanelStore, type ToolCallDiffTarget } from "../../diffPanelStore";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shortcutLabelForCommand, type ShortcutMatchContext } from "../../keybindings";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  formatTerminalContextLabel,
  normalizeTerminalContextText,
  type TerminalContextSelection,
} from "../../lib/terminalContext";
import {
  focusActiveDrawerTerminal,
  focusActivePanelTerminal,
  focusTerminal,
} from "../../lib/terminalFocus";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { isPreviewSupportedInRuntime, useThreadPreviewState } from "../../previewStateStore";
import {
  selectThreadRightPanelState,
  type FileTabMode,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { registerCommands } from "../../shortcuts/dispatcher";
import { readLoadedDeviceState } from "../../state/device";
import { useProjects } from "../../state/entities";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentSnapshotAtom } from "../../state/shell";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { openDeviceSetupDialog } from "../chat/ChatOverlayHosts";
import { ChatRightPanel } from "../chat/ChatRightPanel";
import { PanelLayoutControls, RightPanelMaximizeControl } from "../chat/PanelLayoutControls";
import { RightPanelSurfaceContent } from "../chat/RightPanelSurfaceContent";
import { needsDeviceSetup } from "../chat/useRightPanelActions";
import {
  PersistentThreadTerminalDrawer,
  RightPanelTerminalReconciler,
} from "../PersistentThreadTerminals";
import { addBrowserSurface } from "../preview/addBrowserSurface";
import { AddMemberDialog } from "../rooms/AddMemberDialog";
import { MemberSessionView } from "../rooms/MemberSessionView";
import type { RoomComposerHandle } from "../rooms/RoomComposer";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useDismissedRoomProposals } from "../rooms/roomDismissedProposals";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { useThreadTerminalActions } from "../terminal/useThreadTerminalActions";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { OrcaBotAvatar, OrcaGroupFaces } from "./OrcaBotAvatar";
import { OrcaBotChatPane } from "./OrcaBotChatPane";
import { OrcaBotSettingsPanel, OrcaGroupSettingsPanel } from "./OrcaBotSettingsPanel";
import { OrcaGroupChatPane } from "./OrcaGroupChatPane";
import { OrcaItemDetailPane } from "./OrcaItemDetailPane";
import { OrcaItemsList } from "./OrcaItemsList";
import {
  OrcaBotPanelHeader,
  OrcaGroupPanelHeader,
  OrcaItemsFilterMenu,
  type OrcaGroupHeaderMember,
} from "./OrcaPanelChrome";
import {
  collectBotAgentDirectories,
  resolveRoomWorkspaceContext,
  surfacesToCloseOnFolderSwitch,
} from "./roomWorkspaceContext.logic";
import {
  WORKBENCH_ITEM_DEFAULT_STALE_DAYS,
  WORKBENCH_ITEM_NO_FILTER,
  resolveBotEffectiveAvatar,
  useLiveMinuteNow,
  workbenchItemsNeedingOwner,
  type WorkbenchItemFilter,
  type WorkbenchItemLink,
} from "./types";
import {
  activeRoomBotMembers,
  projectBotWorkbenchData,
  projectGroupWorkbenchData,
  useOrcaGroupContextLedger,
  useWorkbenchEnvironmentId,
} from "./useOrcaWorkbenchData";

const RIGHT_WIDTH_STORAGE_KEY = "n9code:orca-workbench-right-width";
const WORKBENCH_COMPACT_BREAKPOINT = 820;
const WORKBENCH_SHEET_ANIMATION_MS = 180;
const ALWAYS_ALLOWED = Atom.make(true);
const EMPTY_FILE_PENDING_SET: ReadonlySet<string> = new Set();

function formatTerminalSelectionForRoom(selection: TerminalContextSelection): string {
  const body = normalizeTerminalContextText(selection.text);
  if (body.length === 0) return "";
  return `${formatTerminalContextLabel(selection)}\n\`\`\`\n${body}\n\`\`\``;
}

export function OrcaWorkbenchShell(props: {
  readonly title: string;
  readonly headerContent?: ReactNode;
  readonly headerActions?: ReactNode;
  readonly center: ReactNode;
  readonly rightPanel: ReactNode;
  readonly panelRef?: ScopedThreadRef | undefined;
  readonly diffThreadRef?: ScopedThreadRef | null | undefined;
  readonly activeProject?: EnvironmentProject | null | undefined;
  readonly activeWorkspaceRoot?: string | undefined;
  readonly filesAvailable?: boolean | undefined;
  readonly diffAvailable?: boolean | undefined;
  readonly terminalAvailable?: boolean | undefined;
  readonly filesDisabledReason?: string | null | undefined;
  readonly diffDisabledReason?: string | null | undefined;
  readonly terminalDisabledReason?: string | null | undefined;
  readonly onAddTerminalContext?: ((selection: TerminalContextSelection) => void) | undefined;
  readonly defaultRightOpen?: boolean;
  /** Opens the right panel immediately when landing directly on Settings or Member settings. */
  readonly initialCompactDrawerOpen?: boolean;
  readonly drawerSyncKey?: string;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const [rootElement, setRootElement] = useState<HTMLDivElement | null>(null);
  const [workspaceRowElement, setWorkspaceRowElement] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(1200);
  const [pendingFileSurfaceIds, setPendingFileSurfaceIds] = useState<ReadonlySet<string>>(
    () => EMPTY_FILE_PENDING_SET,
  );
  const sheet = containerWidth < WORKBENCH_COMPACT_BREAKPOINT;

  const fallbackPanelRef = scopeThreadRef(
    EnvironmentId.make("workbench"),
    ThreadId.make(`workbench:${props.drawerSyncKey ?? props.title}`),
  );
  const panelRef = props.panelRef ?? fallbackPanelRef;
  const panelKey = scopedThreadKey(panelRef);
  const hasRealEnvironment = props.panelRef !== undefined;

  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(hasRealEnvironment ? panelRef.environmentId : null),
  );
  const canOperateTerminal = useEnvironmentScope(
    hasRealEnvironment ? panelRef.environmentId : null,
    AuthTerminalOperateScope,
  );
  const canOperatePreview = useEnvironmentScope(
    hasRealEnvironment ? panelRef.environmentId : null,
    AuthPreviewOperateScope,
  );
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const previewState = useThreadPreviewState(hasRealEnvironment ? panelRef : null);
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: hasRealEnvironment ? panelRef.environmentId : null,
    threadId: hasRealEnvironment ? panelRef.threadId : null,
  });
  const terminalActions = useThreadTerminalActions(
    hasRealEnvironment ? panelRef : null,
    props.activeProject ?? null,
  );

  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, panelRef),
  );
  const activeSurface =
    rightPanelState.surfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId) ??
    null;
  const rightPanelOpen = rightPanelState.isOpen && rightPanelState.surfaces.length > 0;
  const rightPanelMaximized = rightPanelOpen && !sheet && rightPanelState.maximized === true;
  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, panelRef),
  );

  const filesAvailable = props.filesAvailable ?? props.activeProject != null;
  const diffAvailable = props.diffAvailable ?? false;
  const terminalAvailable = props.terminalAvailable ?? false;
  const canRunTerminal = hasRealEnvironment && terminalAvailable && canOperateTerminal;
  const browserAvailable =
    hasRealEnvironment &&
    canOperatePreview &&
    (isPreviewSupportedInRuntime() ||
      serverConfig?.environment.capabilities.serverBrowser === true ||
      isPreviewAvailableFor(panelRef.environmentId));

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- measures container width to switch ChatRightPanel between inline and sheet below 820px
  useLayoutEffect(() => {
    if (rootElement === null) return;
    const apply = (width: number) => {
      if (width <= 0) return;
      const rounded = Math.round(width);
      setContainerWidth((current) => (current === rounded ? current : rounded));
    };
    apply(rootElement.getBoundingClientRect().width);
    return observeResize(rootElement, (entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) apply(entry.contentRect.width);
    });
  }, [rootElement]);

  const hasWorkbenchHome = props.rightPanel !== null;
  const shouldOpenDefault = props.defaultRightOpen !== false;
  const shouldOpenInitialSettings = props.initialCompactDrawerOpen === true;
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- opens the default workbench-home tab once when a room or bot panel has no saved surfaces
  useEffect(() => {
    if (!hasWorkbenchHome) return;
    const store = useRightPanelStore.getState();
    const current = store.byThreadKey[panelKey];
    if (current === undefined) {
      if (shouldOpenInitialSettings || (!sheet && shouldOpenDefault)) {
        store.open(panelRef, "workbench-home");
      }
      return;
    }
    if (shouldOpenInitialSettings) {
      store.open(panelRef, "workbench-home");
    }
  }, [hasWorkbenchHome, panelKey, panelRef, sheet, shouldOpenDefault, shouldOpenInitialSettings]);

  const toggleTerminalDrawer = useStableCallback(() => {
    if (!canRunTerminal) return;
    const store = useTerminalUiStateStore.getState();
    const nextOpen = !selectThreadTerminalUiState(store.terminalUiStateByThreadKey, panelRef)
      .terminalOpen;
    store.setTerminalOpen(panelRef, nextOpen);
    if (nextOpen) focusActiveDrawerTerminal(panelRef);
  });

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- registers terminal.toggle shortcut for the active workbench window
  useEffect(() => {
    if (!canRunTerminal) return;
    return registerCommands(
      {
        "terminal.toggle": (event) => {
          event.preventDefault();
          toggleTerminalDrawer();
        },
      },
      { view: ownerWindow },
    );
  }, [canRunTerminal, ownerWindow, toggleTerminalDrawer]);

  const terminalLabelsById = new Map<string, string>();
  for (const session of knownTerminalSessions ?? []) {
    terminalLabelsById.set(
      session.target.terminalId,
      resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, m),
    );
  }

  const toggleRightPanel = useStableCallback(() => {
    const store = useRightPanelStore.getState();
    const current = selectThreadRightPanelState(store.byThreadKey, panelRef);
    if (current.isOpen && current.surfaces.length > 0) {
      store.setMaximized(panelRef, false);
      store.close(panelRef);
      return;
    }
    if (current.surfaces.length > 0) {
      store.show(panelRef);
      return;
    }
    if (hasWorkbenchHome) {
      store.open(panelRef, "workbench-home");
      return;
    }
    if (filesAvailable) {
      store.open(panelRef, "files");
    }
  });

  const toggleRightPanelMaximized = useStableCallback(() => {
    const store = useRightPanelStore.getState();
    const current = selectThreadRightPanelState(store.byThreadKey, panelRef);
    store.setMaximized(panelRef, current.maximized !== true);
  });

  const closeRightPanel = useStableCallback(() => {
    const store = useRightPanelStore.getState();
    store.setMaximized(panelRef, false);
    store.close(panelRef);
  });

  const openWorkbenchHome = useStableCallback(() => {
    useRightPanelStore.getState().open(panelRef, "workbench-home");
  });

  const openFilesSurface = useStableCallback(() => {
    if (!filesAvailable) return;
    useRightPanelStore.getState().open(panelRef, "files");
  });

  const openDiffSurface = useStableCallback(() => {
    if (!diffAvailable) return;
    useRightPanelStore.getState().open(panelRef, "diff");
  });

  const openFileSurface = useStableCallback((relativePath: string, tabMode?: FileTabMode) => {
    useRightPanelStore.getState().openFile(panelRef, relativePath, undefined, tabMode);
  });

  const keepFileSurface = useStableCallback((relativePath: string) => {
    useRightPanelStore.getState().keepFile(panelRef, relativePath);
  });

  const openBrowserSurface = useStableCallback((profileId?: string) => {
    if (!browserAvailable) return;
    void addBrowserSurface({ threadRef: panelRef, openPreview, profileId });
  });

  const duplicateBrowserSurface = useStableCallback((surface: RightPanelSurface) => {
    if (!browserAvailable || surface.kind !== "preview" || !surface.resourceId) return;
    const snapshot = previewState.sessions[surface.resourceId];
    void addBrowserSurface({
      threadRef: panelRef,
      openPreview,
      ...(snapshot === undefined ? {} : { duplicateFrom: snapshot }),
    });
  });

  const openDeviceSurface = useStableCallback(() => {
    if (!hasRealEnvironment) return;
    if (
      needsDeviceSetup(
        readLoadedDeviceState(panelRef.environmentId),
        serverConfig?.settings ?? null,
      )
    ) {
      openDeviceSetupDialog(panelKey);
      return;
    }
    useRightPanelStore.getState().open(panelRef, "device");
  });

  const addPanelTerminalSurface = useStableCallback(() => {
    if (!canRunTerminal || !props.activeWorkspaceRoot) return;
    const launched = terminalActions.launchTerminal({
      place: (terminalId) => useRightPanelStore.getState().openTerminal(panelRef, terminalId),
      location: { cwd: props.activeWorkspaceRoot, worktreePath: null },
    });
    if (!launched) return;
    focusTerminal(panelRef, launched.terminalId);
    void launched.result;
  });

  const splitPanelTerminal = useStableCallback((direction: "horizontal" | "vertical") => {
    if (!canRunTerminal || !props.activeWorkspaceRoot || activeSurface?.kind !== "terminal") {
      return;
    }
    const surfaceId = activeSurface.id;
    const launched = terminalActions.launchTerminal({
      place: (terminalId) =>
        useRightPanelStore.getState().splitTerminal(panelRef, surfaceId, terminalId, direction),
      location: { cwd: props.activeWorkspaceRoot, worktreePath: null },
    });
    if (!launched) return;
    focusTerminal(panelRef, launched.terminalId);
    void launched.result;
  });

  const activatePanelTerminal = useStableCallback((terminalId: string) => {
    if (activeSurface?.kind !== "terminal") return;
    useRightPanelStore.getState().activateTerminal(panelRef, activeSurface.id, terminalId);
    focusTerminal(panelRef, terminalId);
  });

  const closePanelTerminal = useStableCallback((terminalId: string) => {
    if (!terminalActions.canWrite() || activeSurface?.kind !== "terminal") return;
    terminalActions.closeTerminalSession(terminalId);
    useRightPanelStore.getState().closeTerminal(panelRef, activeSurface.id, terminalId);
    focusActivePanelTerminal(panelRef);
  });

  const closeSurface = useStableCallback((surface: RightPanelSurface) => {
    if (surface.kind === "terminal" && terminalActions.canWrite()) {
      for (const id of surface.terminalIds) terminalActions.closeTerminalSession(id);
    }
    useRightPanelStore.getState().closeSurface(panelRef, surface.id);
  });

  const closeSelectedSurfaces = useStableCallback((surfaces: readonly RightPanelSurface[]) => {
    for (const surface of surfaces) {
      if (surface.kind === "terminal" && terminalActions.canWrite()) {
        for (const id of surface.terminalIds) terminalActions.closeTerminalSession(id);
      }
    }
    useRightPanelStore.getState().closeSurfaces(
      panelRef,
      surfaces.map((surface) => surface.id),
    );
  });

  const copyRightPanelFilePath = useStableCallback((relativePath: string) => {
    const resolved = props.activeWorkspaceRoot
      ? resolvePathLinkTarget(relativePath, props.activeWorkspaceRoot)
      : relativePath;
    void writeTextToClipboard(formatFilePathForClipboard(resolved));
  });

  const handleFilePendingChange = useStableCallback((relativePath: string, pending: boolean) => {
    const surfaceId = `file:${relativePath}`;
    setPendingFileSurfaceIds((current) => {
      if (pending === current.has(surfaceId)) return current;
      const next = new Set(current);
      if (pending) next.add(surfaceId);
      else next.delete(surfaceId);
      return next;
    });
  });

  const handleOpenInMainView = useStableCallback(
    (surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>) => {
      const targetEnvId =
        surface.kind === "linked-thread" ? surface.environmentId : panelRef.environmentId;
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: targetEnvId, threadId: surface.threadId },
      });
    },
  );

  const handleAddTerminalContext = useStableCallback((selection: TerminalContextSelection) => {
    props.onAddTerminalContext?.(selection);
  });

  const getShortcutContext = useStableCallback((): ShortcutMatchContext => ({
    terminalFocus: false,
    terminalOpen: terminalUiState.terminalOpen,
    rightPanelOpen,
    previewOpen: rightPanelOpen && activeSurface?.kind === "preview",
    previewFocus: false,
    editableFocus: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  }));

  const terminalShortcutLabel = shortcutLabelForCommand(keybindings, "terminal.toggle");
  const rightPanelShortcutLabel = shortcutLabelForCommand(keybindings, "rightPanel.toggle");
  const maximizeShortcutLabel = shortcutLabelForCommand(keybindings, "rightPanel.toggleMaximized");
  const splitShortcutLabel = shortcutLabelForCommand(keybindings, "terminal.split") ?? undefined;
  const splitVerticalShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.splitVertical") ?? undefined;
  const newTerminalShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.new") ?? undefined;
  const closeTerminalShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.close") ?? undefined;

  const terminalLaunchContext =
    props.activeWorkspaceRoot !== undefined
      ? { cwd: props.activeWorkspaceRoot, worktreePath: null }
      : null;

  const sideChatParentPanel = {
    hostRef: panelRef,
    openToolDiff: openDiffSurface,
    runShellCommand: () => {
      if (!canRunTerminal) return;
      useTerminalUiStateStore.getState().setTerminalOpen(panelRef, true);
      focusActiveDrawerTerminal(panelRef);
    },
  };

  const panelControls = (
    <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      {rightPanelOpen && !sheet ? (
        <RightPanelMaximizeControl
          maximized={rightPanelMaximized}
          onToggle={toggleRightPanelMaximized}
          shortcutLabel={maximizeShortcutLabel}
        />
      ) : null}
      <PanelLayoutControls
        showThreadPanelControl={false}
        showTerminalControl={hasRealEnvironment}
        showRightPanelControl
        terminalAvailable={canRunTerminal}
        terminalOpen={terminalUiState.terminalOpen}
        terminalShortcutLabel={terminalShortcutLabel}
        terminalUnavailableLabel={props.terminalDisabledReason ?? undefined}
        threadPanelOpen={false}
        threadPanelPresentation="inline"
        threadPanelShortcutLabel={null}
        rightPanelAvailable={hasRealEnvironment || hasWorkbenchHome}
        rightPanelOpen={rightPanelOpen}
        rightPanelShortcutLabel={rightPanelShortcutLabel}
        onToggleTerminal={toggleTerminalDrawer}
        onToggleThreadPanel={() => undefined}
        onToggleRightPanel={toggleRightPanel}
      />
    </div>
  );

  const rightPanelContent =
    activeSurface === null ? null : (
      <RightPanelSurfaceContent
        surface={activeSurface}
        activeSurfaceId={activeSurface.id}
        threadRef={panelRef}
        serverThreadRef={props.diffThreadRef ?? null}
        environmentId={panelRef.environmentId}
        visible={rightPanelOpen}
        composerDraftTarget={panelRef}
        keybindings={keybindings}
        previewScripts={props.activeProject?.scripts}
        workspaceMutationId={null}
        workspaceRevision={null}
        getShortcutContext={getShortcutContext}
        onSendAnnotation={() => undefined}
        onCloseSurface={closeSurface}
        workbenchHome={props.rightPanel}
        sideChatParentPanel={sideChatParentPanel}
        onOpenInMainView={handleOpenInMainView}
        terminal={{
          launchContext: terminalLaunchContext,
          projectOverride: props.activeProject ?? null,
          keybindings,
          onAddTerminalContext: handleAddTerminalContext,
          onSplitTerminal: () => splitPanelTerminal("horizontal"),
          onSplitTerminalVertical: () => splitPanelTerminal("vertical"),
          onNewTerminal: addPanelTerminalSurface,
          onActiveTerminalChange: activatePanelTerminal,
          onCloseTerminal: closePanelTerminal,
          splitShortcutLabel,
          splitVerticalShortcutLabel,
          newShortcutLabel: newTerminalShortcutLabel,
          closeShortcutLabel: closeTerminalShortcutLabel,
        }}
        pullRequest={{
          capabilityKnown: true,
          supported: false,
          projectId: props.activeProject?.id ?? null,
          pullRequests: [],
          linkedPullRequest: null,
          branchPullRequest: null,
          onBack: undefined,
        }}
        issuesSupported={serverConfig?.environment.capabilities.issues === true}
        files={{
          projectId: props.activeProject?.id,
          projectName: props.activeProject?.title ?? null,
          workspaceRoot: props.activeWorkspaceRoot,
          availableEditors: serverConfig?.availableEditors ?? [],
          pendingSurfaceIds: pendingFileSurfaceIds,
          onOpenFile: openFileSurface,
          onPendingChange: handleFilePendingChange,
        }}
      />
    );

  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div
        ref={setRootElement}
        data-testid="orca-workbench-shell"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
          {props.headerContent ?? (
            <h1 className="min-w-0 flex-1 truncate font-semibold text-sm text-foreground">
              {props.title}
            </h1>
          )}
          {props.headerActions === undefined ? null : (
            <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
              {props.headerActions}
            </div>
          )}
          {panelControls}
        </WorkspacePageHeader>

        <div
          ref={setWorkspaceRowElement}
          className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          {rightPanelMaximized ? null : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col sm:min-w-[320px]">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">{props.center}</div>
              {canRunTerminal && terminalLaunchContext !== null ? (
                <>
                  <PersistentThreadTerminalDrawer
                    active
                    threadRef={panelRef}
                    threadId={panelRef.threadId}
                    composerHeight={0}
                    launchContext={terminalLaunchContext}
                    projectOverride={props.activeProject ?? null}
                    splitShortcutLabel={splitShortcutLabel}
                    splitVerticalShortcutLabel={splitVerticalShortcutLabel}
                    newShortcutLabel={newTerminalShortcutLabel}
                    closeShortcutLabel={closeTerminalShortcutLabel}
                    keybindings={keybindings}
                    onAddTerminalContext={handleAddTerminalContext}
                  />
                  <RightPanelTerminalReconciler threadRef={panelRef} />
                </>
              ) : null}
            </div>
          )}

          {rightPanelOpen || sheet ? (
            <ChatRightPanel
              open={rightPanelOpen}
              sheet={sheet}
              maximized={rightPanelMaximized}
              workspaceLayoutElement={workspaceRowElement}
              widthStorageKey={RIGHT_WIDTH_STORAGE_KEY}
              sheetAnimationDurationMs={WORKBENCH_SHEET_ANIMATION_MS}
              onCloseSheet={closeRightPanel}
              keybindings={keybindings}
              getShortcutContext={getShortcutContext}
              layoutControls={sheet ? panelControls : undefined}
              surfaces={rightPanelState.surfaces}
              selectionScope={panelKey}
              environmentId={hasRealEnvironment ? panelRef.environmentId : null}
              activeSurfaceId={activeSurface?.id ?? null}
              pendingSurfaceIds={pendingFileSurfaceIds}
              previewSessions={previewState.sessions}
              desktopByTabId={previewState.desktopByTabId}
              terminalLabelsById={terminalLabelsById}
              onActivate={(surface) =>
                useRightPanelStore.getState().activateSurface(panelRef, surface.id)
              }
              onKeepFile={keepFileSurface}
              onCloseSurface={closeSurface}
              onCloseSelectedSurfaces={closeSelectedSurfaces}
              onOpenInMainView={handleOpenInMainView}
              onRenameDevice={(surfaceId, title) =>
                useRightPanelStore.getState().renameDevice(panelRef, surfaceId, title)
              }
              onCloseOtherSurfaces={(surface) =>
                useRightPanelStore.getState().closeOtherSurfaces(panelRef, surface.id)
              }
              onCloseSurfacesToRight={(surface) =>
                useRightPanelStore.getState().closeSurfacesToRight(panelRef, surface.id)
              }
              onCloseAllSurfaces={() => useRightPanelStore.getState().closeAllSurfaces(panelRef)}
              onMoveSurfaces={(surfaceIds, targetId) =>
                useRightPanelStore.getState().moveSurfaces(panelRef, surfaceIds, targetId)
              }
              onCopyFilePath={copyRightPanelFilePath}
              onDuplicateBrowser={duplicateBrowserSurface}
              onAddBrowser={() => openBrowserSurface()}
              onAddBrowserInProfile={(profileId) => openBrowserSurface(profileId)}
              onAddTerminal={addPanelTerminalSurface}
              onAddDiff={openDiffSurface}
              onAddFiles={openFilesSurface}
              onAddPullRequest={() => undefined}
              onAddPullRequests={() => undefined}
              onAddDevice={openDeviceSurface}
              onAddWorkbenchHome={hasWorkbenchHome ? openWorkbenchHome : undefined}
              browserAvailable={browserAvailable}
              terminalAvailable={canRunTerminal}
              diffAvailable={diffAvailable}
              filesAvailable={filesAvailable}
              pullRequestAvailable={false}
              pullRequestsAvailable={false}
              deviceAvailable={hasRealEnvironment}
              workbenchHomeAvailable={hasWorkbenchHome}
              filesDisabledReason={props.filesDisabledReason}
              diffDisabledReason={props.diffDisabledReason}
              terminalDisabledReason={props.terminalDisabledReason}
            >
              {rightPanelContent}
            </ChatRightPanel>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}

function LabsDisabledView() {
  return (
    <SidebarInset {...workspaceAreaProps("rooms", 1)} className="h-dvh">
      <WorkspacePageHeader electron={isElectron} className="border-b" />
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 p-8 text-center">
        <h1 className="font-semibold text-xl">
          <T>N9 Bots are off</T>
        </h1>
        <p className="text-muted-foreground text-sm">
          <T>Turn on N9 Bots in Labs to open N9 Bots from the command palette.</T>
        </p>
        <Button render={<Link to="/settings/labs" />}>
          <T>Open Labs</T>
        </Button>
      </div>
    </SidebarInset>
  );
}

function DisconnectedEnvironmentView(props: { readonly askedEnv: string | undefined }) {
  return (
    <SidebarInset {...workspaceAreaProps("rooms", 1)} className="h-dvh">
      <WorkspacePageHeader electron={isElectron} className="border-b" />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p className="font-medium">
          {props.askedEnv === undefined ? (
            <T>Connect an environment to use N9 Bots.</T>
          ) : (
            <T>This environment is not connected.</T>
          )}
        </p>
        <p className="max-w-sm text-muted-foreground text-sm">
          <T>Connect an environment in Settings to start using N9 Bots.</T>
        </p>
      </div>
    </SidebarInset>
  );
}

function ConnectedBotWorkbench(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly initialRightView: "items" | "settings";
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const now = useLiveMinuteNow();
  const { dismissed } = useDismissedRoomProposals();
  const projects = useProjects();

  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  // Keep global failure reporting enabled on commands without a dedicated inline error surface.
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending);

  const scopeKey = `${props.environmentId}:${props.botId}:${props.initialRightView}`;
  const [panelState, setPanelState] = useState<{
    readonly scope: string;
    readonly mode: "items" | "settings";
    readonly selectedItemUid: string | null;
    readonly filter: WorkbenchItemFilter;
  }>(() => ({
    scope: scopeKey,
    mode: props.initialRightView,
    selectedItemUid: null,
    filter: WORKBENCH_ITEM_NO_FILTER,
  }));

  const current =
    panelState.scope === scopeKey
      ? panelState
      : {
          scope: scopeKey,
          mode: props.initialRightView,
          selectedItemUid: null,
          filter: WORKBENCH_ITEM_NO_FILTER,
        };

  const updatePanel = (
    patch: Partial<{
      readonly mode: "items" | "settings";
      readonly selectedItemUid: string | null;
      readonly filter: WorkbenchItemFilter;
    }>,
  ) => {
    setPanelState({
      ...current,
      ...patch,
      scope: scopeKey,
    });
  };

  const handleCloseSettings = () => {
    if (props.initialRightView === "settings") {
      void navigate({
        to: "/bots/$botId",
        params: { botId: props.botId },
        search: { env: props.environmentId },
      });
      return;
    }
    updatePanel({ mode: "items" });
  };

  const bot = botQuery.data;
  if (botQuery.error !== null && bot === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Bot`}
        defaultRightOpen={false}
        center={
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p role="alert" className="max-w-sm text-destructive text-sm">
              {botQuery.error}
            </p>
            <Button size="compact" variant="outline" onClick={() => botQuery.refresh()}>
              <T>Retry</T>
            </Button>
          </div>
        }
        rightPanel={null}
      />
    );
  }
  if (bot === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Bot`}
        defaultRightOpen={false}
        center={
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
            <p role="status" className="text-sm text-muted-foreground">
              {botQuery.isPending ? <T>Loading Bot…</T> : <T>That Bot is not available.</T>}
            </p>
          </div>
        }
        rightPanel={null}
      />
    );
  }

  const rooms = roomsQuery.data?.rooms ?? [];
  const activeRoomCount = rooms.filter(
    (summary) =>
      summary.room.archivedAt === null &&
      summary.members.some(
        (member) =>
          member.kind === "bot" &&
          member.status !== "removed" &&
          (member.sourceBotId === bot.botId || member.botId === bot.botId),
      ),
  ).length;

  const botPanelRef = scopeThreadRef(
    props.environmentId,
    bot.standaloneThreadId ?? ThreadId.make(`bot-workbench:${bot.botId}`),
  );
  const botThread =
    bot.standaloneThreadId === null
      ? undefined
      : snapshot?.threads.find((thread) => thread.id === bot.standaloneThreadId);
  const botProject =
    botThread === undefined
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === props.environmentId && project.id === botThread.projectId,
        ) ?? null);
  const botCwd = botThread?.worktreePath ?? botProject?.workspaceRoot;
  const botAgentDirectories = collectBotAgentDirectories({
    environmentId: props.environmentId,
    botId: bot.botId,
    botCwd,
    rooms,
    projects,
    snapshot,
  });
  const botDiffThreadRef =
    bot.standaloneThreadId === null
      ? null
      : scopeThreadRef(props.environmentId, bot.standaloneThreadId);

  const openThread = (threadId: ThreadId) => {
    useRightPanelStore.getState().openThread(botPanelRef, threadId);
  };

  const openRoom = (roomId: RoomId) => {
    void navigate({
      to: "/rooms/$roomId",
      params: { roomId },
      search: { env: props.environmentId },
    });
  };

  const handleOpenLink = (link: WorkbenchItemLink) => {
    if (link.kind === "thread") {
      openThread(link.ref as ThreadId);
    } else if (link.href !== undefined) {
      ownerWindow.open(link.href, "_blank", "noopener,noreferrer");
    }
  };

  const projected = projectBotWorkbenchData({
    bot,
    rooms,
    snapshot,
    dismissedProposals: dismissed,
    onOpenThread: openThread,
    onOpenRoom: openRoom,
    onApproveProposal: async (roomId, deliveryId) => {
      const result = await acceptPending({
        environmentId: props.environmentId,
        input: { roomId, deliveryId: MessageId.make(deliveryId) },
      });
      if (result._tag === "Success") {
        roomsQuery.refresh();
      }
    },
    now,
  });

  const selectedItem =
    current.selectedItemUid === null
      ? null
      : (projected.items.find((item) => item.uid === current.selectedItemUid) ?? null);

  const needsYouCount =
    projected.asks.length +
    workbenchItemsNeedingOwner(projected.items, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, now);

  const botStatusLabel =
    bot.status === "deleted"
      ? gt`Deleted`
      : needsYouCount > 0 && projected.workingCount > 0
        ? gt`${{ needsYou: needsYouCount }} need you · ${{ working: projected.workingCount }} working`
        : needsYouCount > 0
          ? gt`${{ count: needsYouCount }} need you`
          : projected.workingCount > 0
            ? gt`Working`
            : gt`Idle`;

  const botHeaderContent = (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <OrcaBotAvatar
        id={bot.botId}
        name={bot.name}
        avatar={resolveBotEffectiveAvatar(bot)}
        className="size-6 shrink-0 rounded-md text-3xs"
      />
      <h1 className="min-w-0 truncate font-semibold text-sm text-foreground">{bot.name}</h1>
      <span className="shrink-0 rounded-full bg-foreground/[0.05] px-2 py-0.5 text-3xs font-medium text-muted-foreground">
        {botStatusLabel}
      </span>
    </div>
  );

  const botParentPanel =
    bot.standaloneThreadId === null
      ? undefined
      : {
          hostRef: botPanelRef,
          openToolDiff: (target: ToolCallDiffTarget) => {
            useDiffPanelStore.getState().selectToolCall(botPanelRef, target);
            useRightPanelStore.getState().open(botPanelRef, "diff");
          },
          runShellCommand: () => {
            if (botProject === null) return;
            useTerminalUiStateStore.getState().setTerminalOpen(botPanelRef, true);
            focusActiveDrawerTerminal(botPanelRef);
          },
        };

  const rightPanel =
    current.mode === "settings" ? (
      <OrcaBotSettingsPanel
        environmentId={props.environmentId}
        bot={bot}
        activeRoomCount={activeRoomCount}
        onBack={handleCloseSettings}
        onSoftDeleted={() => roomsQuery.refresh()}
        onDeletedHard={() => {
          roomsQuery.refresh();
          void navigate({
            to: "/bots",
            search: { env: props.environmentId },
            replace: true,
          });
        }}
      />
    ) : selectedItem !== null ? (
      <OrcaItemDetailPane
        item={selectedItem}
        environmentId={props.environmentId}
        threadRef={botPanelRef}
        cwd={botCwd}
        panelRoot={botCwd}
        agentDirectories={() => botAgentDirectories}
        onBack={() => updatePanel({ selectedItemUid: null })}
        onOpenLink={handleOpenLink}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pr-2 pb-4 pl-3.5">
        <OrcaBotPanelHeader
          needsYouCount={needsYouCount}
          filter={
            <OrcaItemsFilterMenu
              filter={current.filter}
              onFilterChange={(filter) => updatePanel({ filter })}
            />
          }
          onOpenSettings={() => updatePanel({ mode: "settings", selectedItemUid: null })}
        />
        <div className="mt-2 flex flex-col gap-3.5">
          <OrcaItemsList
            scopeKey={scopeKey}
            asks={projected.asks}
            items={projected.items}
            filter={current.filter}
            onOpenItem={(item) => updatePanel({ selectedItemUid: item.uid })}
          />
        </div>
      </div>
    );

  return (
    <OrcaWorkbenchShell
      title={bot.name}
      headerContent={botHeaderContent}
      panelRef={botPanelRef}
      diffThreadRef={botDiffThreadRef}
      activeProject={botProject}
      activeWorkspaceRoot={botCwd}
      filesAvailable={botProject !== null}
      diffAvailable={botDiffThreadRef !== null && botProject !== null}
      terminalAvailable={botProject !== null}
      defaultRightOpen
      initialCompactDrawerOpen={props.initialRightView === "settings"}
      drawerSyncKey={scopeKey}
      center={
        <OrcaBotChatPane
          key={`${props.environmentId}:${bot.botId}`}
          environmentId={props.environmentId}
          bot={bot}
          parentPanel={botParentPanel}
          onDeletedHard={() => {
            roomsQuery.refresh();
            void navigate({
              to: "/bots",
              search: { env: props.environmentId },
              replace: true,
            });
          }}
        />
      }
      rightPanel={rightPanel}
    />
  );
}

function ConnectedGroupWorkbench(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly memberId: string | undefined;
  readonly threadId: string | undefined;
  readonly memberSettingsId: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const now = useLiveMinuteNow();
  const { dismissed } = useDismissedRoomProposals();
  const projects = useProjects();

  const summaryQuery = useEnvironmentQuery(
    roomEnvironment.get({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
  );
  const botsQuery = useEnvironmentQuery(
    botEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const ledger = useOrcaGroupContextLedger(props.environmentId, props.roomId);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));

  // Keep global failure reporting enabled on commands without a dedicated inline error surface.
  const stopRoom = useAtomCommand(roomEnvironment.stop);
  const resumeRoom = useAtomCommand(roomEnvironment.resume);
  const archiveRoom = useAtomCommand(roomEnvironment.archive);
  const unarchiveRoom = useAtomCommand(roomEnvironment.unarchive);
  const deleteRoom = useAtomCommand(roomEnvironment.delete);

  const canOperate = useAtomValue(
    roomEnvironment.postMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canInstantiate = useAtomValue(
    roomEnvironment.instantiateMember.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canArchive = useAtomValue(
    roomEnvironment.archive.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUnarchive = useAtomValue(
    roomEnvironment.unarchive.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canDelete = useAtomValue(
    roomEnvironment.delete.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const initialMode: "items" | "settings" =
    props.memberSettingsId !== undefined ? "settings" : "items";
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [selectedFolderByRoom, setSelectedFolderByRoom] = useState<{
    readonly roomId: RoomId;
    readonly projectId: ProjectId | null;
  }>({ roomId: props.roomId, projectId: null });
  const composerHandleRef = useRef<RoomComposerHandle | null>(null);
  const registerComposer = useStableCallback((handle: RoomComposerHandle | null) => {
    composerHandleRef.current = handle;
  });
  const handleInsertTerminalContext = useStableCallback((selection: TerminalContextSelection) => {
    const formatted = formatTerminalSelectionForRoom(selection);
    if (formatted.length > 0) {
      composerHandleRef.current?.insertText(formatted);
    }
  });

  const scopeKey = `${props.environmentId}:${props.roomId}:${props.memberSettingsId ?? ""}`;
  const [panelState, setPanelState] = useState<{
    readonly scope: string;
    readonly mode: "items" | "settings";
    readonly selectedItemUid: string | null;
    readonly filter: WorkbenchItemFilter;
  }>(() => ({
    scope: scopeKey,
    mode: initialMode,
    selectedItemUid: null,
    filter: WORKBENCH_ITEM_NO_FILTER,
  }));

  const current =
    panelState.scope === scopeKey
      ? panelState
      : {
          scope: scopeKey,
          mode: initialMode,
          selectedItemUid: null,
          filter: WORKBENCH_ITEM_NO_FILTER,
        };

  const updatePanel = (
    patch: Partial<{
      readonly mode: "items" | "settings";
      readonly selectedItemUid: string | null;
      readonly filter: WorkbenchItemFilter;
    }>,
  ) => {
    setPanelState({ ...current, ...patch, scope: scopeKey });
  };

  const handleCloseGroupSettings = () => {
    if (props.memberSettingsId !== undefined) {
      void navigate({
        to: "/rooms/$roomId",
        params: { roomId: props.roomId },
        search: { env: props.environmentId },
        replace: true,
      });
      return;
    }
    updatePanel({ mode: "items" });
  };

  const summary = summaryQuery.data;
  if (summaryQuery.error !== null && summary === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Group`}
        defaultRightOpen={false}
        center={
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p role="alert" className="max-w-sm text-destructive text-sm">
              {summaryQuery.error}
            </p>
            <Button size="compact" variant="outline" onClick={() => summaryQuery.refresh()}>
              <T>Retry</T>
            </Button>
          </div>
        }
        rightPanel={null}
      />
    );
  }
  if (summary === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Group`}
        defaultRightOpen={false}
        center={
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
            <p role="status" className="text-sm text-muted-foreground">
              {summaryQuery.isPending ? <T>Loading group…</T> : <T>That group is not available.</T>}
            </p>
          </div>
        }
        rightPanel={null}
      />
    );
  }

  const archived = summary.room.archivedAt !== null;
  const legacyRoom = roomProjectBinding(summary.room) !== "project";
  const botById = new Map((botsQuery.data?.bots ?? []).map((bot) => [bot.botId, bot]));
  const members = activeRoomBotMembers(summary.members);
  const roomPanelRef = scopeThreadRef(props.environmentId, summary.room.hostThreadId);
  const selectedProjectId =
    selectedFolderByRoom.roomId === props.roomId ? selectedFolderByRoom.projectId : null;
  const workspaceCtx = resolveRoomWorkspaceContext({
    environmentId: props.environmentId,
    summary,
    projects,
    snapshot,
    selectedProjectId,
    resolve: m,
  });

  const openThreadSideBySide = (threadId: ThreadId) => {
    useRightPanelStore.getState().openThread(roomPanelRef, threadId);
  };

  const handleOpenLink = (link: WorkbenchItemLink) => {
    if (link.kind === "thread") {
      openThreadSideBySide(link.ref as ThreadId);
    } else if (link.href !== undefined) {
      ownerWindow.open(link.href, "_blank", "noopener,noreferrer");
    }
  };

  const focusApprovalDock = () => {
    const docks = ownerWindow.document.querySelectorAll<HTMLElement>("[data-room-approval-dock]");
    const dock = [...docks].find((el) => el.dataset.roomApprovalDock === props.roomId) ?? null;
    if (dock === null) return;
    dock.scrollIntoView({ block: "nearest", behavior: "smooth" });
    dock.focus({ preventScroll: true });
  };

  const projected = projectGroupWorkbenchData({
    summary,
    ledger,
    snapshot,
    dismissedProposals: dismissed,
    onOpenThread: openThreadSideBySide,
    onFocusProposal: focusApprovalDock,
    now,
  });

  const headerMembers: OrcaGroupHeaderMember[] = members.map((member) => {
    const linkedBotId = member.sourceBotId ?? member.botId;
    const linkedBot = linkedBotId == null ? undefined : botById.get(linkedBotId);
    const statusLabel =
      member.health === "working"
        ? gt`Working`
        : member.health === "waiting"
          ? gt`Needs you`
          : member.health === "stalled"
            ? gt`Stalled`
            : member.health === "crashed"
              ? gt`Crashed`
              : gt`Idle`;
    return {
      memberId: member.memberId,
      botId: linkedBotId,
      id: linkedBotId ?? member.memberId,
      name: member.name,
      avatar: linkedBot === undefined ? null : resolveBotEffectiveAvatar(linkedBot),
      statusLabel,
    };
  });

  const filterMembers = members.map((member) => {
    const ownerBotId = member.sourceBotId ?? member.botId ?? member.memberId;
    const openCount = projected.items.filter(
      (item) =>
        item.ownerBotId === ownerBotId && item.status !== "done" && item.status !== "canceled",
    ).length;
    return { botId: ownerBotId, name: member.name, openCount };
  });

  const selectedItem =
    current.selectedItemUid === null
      ? null
      : (projected.items.find((item) => item.uid === current.selectedItemUid) ?? null);

  const needsYouCount =
    projected.asks.length +
    workbenchItemsNeedingOwner(projected.items, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, now);

  const handleTogglePause = async () => {
    if (!canOperate || archived) return;
    if (summary.state.paused) {
      await resumeRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    } else {
      await stopRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    }
  };

  const handleToggleArchive = async () => {
    if (archived) {
      if (!canUnarchive) return;
      await unarchiveRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    } else {
      if (!canArchive) return;
      await archiveRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    }
  };

  const handleDeleteRoom = async () => {
    if (!canDelete) return;
    const activeTaskCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
      (task) => task.roomId === props.roomId && task.enabled,
    ).length;
    const confirmMessage =
      activeTaskCount > 0
        ? gt`Delete ${{ name: summary.room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records, and ${plural({ count: activeTaskCount }, { one: part`${{ count: activeTaskCount }} active scheduled task`, other: part`${{ count: activeTaskCount }} active scheduled tasks` })} targeting this room will be paused.`
        : gt`Delete ${{ name: summary.room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await deleteRoom({
      environmentId: props.environmentId,
      input: { roomId: props.roomId },
    });
    if (result._tag === "Success") {
      void navigate({
        to: "/rooms",
        search: { env: props.environmentId },
        replace: true,
      });
    }
  };

  const handleSelectMember = (memberId: string, botId: string | null) => {
    const member = members.find((candidate) => candidate.memberId === memberId);
    if (member !== undefined && !isPendingRoomThreadId(member.threadId)) {
      openThreadSideBySide(member.threadId);
      return;
    }
    if (botId !== null && botById.has(botId)) {
      void navigate({
        to: "/bots/$botId",
        params: { botId },
        search: { env: props.environmentId },
      });
      return;
    }
    void navigate({
      to: "/rooms/$roomId",
      params: { roomId: props.roomId },
      search: { env: props.environmentId, member: memberId },
    });
  };

  const openGroupSettings = () => {
    updatePanel({ mode: "settings", selectedItemUid: null });
    useRightPanelStore.getState().open(roomPanelRef, "workbench-home");
  };

  const groupStatusLabel = archived
    ? gt`Archived`
    : summary.state.paused
      ? gt`Stopped`
      : needsYouCount > 0 && projected.workingCount > 0
        ? gt`${{ needsYou: needsYouCount }} need you · ${{ working: projected.workingCount }} working`
        : needsYouCount > 0
          ? gt`${{ count: needsYouCount }} need you`
          : projected.workingCount > 0
            ? gt`${{ count: projected.workingCount }} working`
            : gt`${plural(
                { count: headerMembers.length },
                {
                  one: part`${{ count: headerMembers.length }} member`,
                  other: part`${{ count: headerMembers.length }} members`,
                },
              )}`;

  const groupHeaderContent = (
    <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
      <Menu>
        <MenuTrigger
          aria-label={gt`Group members`}
          className="flex shrink-0 cursor-pointer items-center justify-center rounded-full p-0.5 outline-hidden ring-ring transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
        >
          <OrcaGroupFaces
            members={headerMembers}
            fallbackName={summary.room.name}
            slot={28}
            ringClassName="ring-background"
          />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuGroup>
            <MenuGroupLabel>
              <T>Members</T>
            </MenuGroupLabel>
            {headerMembers.length === 0 ? (
              <MenuItem disabled>
                <T>No bot members yet</T>
              </MenuItem>
            ) : (
              headerMembers.map((member) => (
                <MenuItem
                  key={member.memberId}
                  onClick={() => handleSelectMember(member.memberId, member.botId)}
                >
                  <OrcaBotAvatar
                    id={member.id}
                    name={member.name}
                    avatar={member.avatar}
                    className="size-5 rounded-full text-3xs"
                  />
                  <span className="min-w-0 flex-1 truncate">{member.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {member.statusLabel}
                  </span>
                </MenuItem>
              ))
            )}
          </MenuGroup>
          {!archived && !legacyRoom ? (
            <>
              <MenuSeparator />
              <MenuItem disabled={!canInstantiate} onClick={() => setAddMemberOpen(true)}>
                <PlusIcon aria-hidden="true" />
                <T>Add member</T>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      <h1 className="min-w-0 truncate font-semibold text-sm text-foreground">
        {summary.room.name}
      </h1>
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.05] px-2 py-0.5 text-3xs font-medium text-muted-foreground">
        {projected.workingCount > 0 && !archived && !summary.state.paused ? (
          <span className="size-1.5 rounded-full bg-agent-working" aria-hidden="true" />
        ) : null}
        {groupStatusLabel}
      </span>
    </div>
  );

  const groupHeaderActions = (
    <>
      {workspaceCtx.mode === "legacy-multi-folder" && workspaceCtx.mountedProjects.length > 1 ? (
        <Select
          value={workspaceCtx.activeProject?.id ?? ""}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            const nextProjectId = ProjectId.make(value);
            setSelectedFolderByRoom({ roomId: props.roomId, projectId: nextProjectId });
            const nextCtx = resolveRoomWorkspaceContext({
              environmentId: props.environmentId,
              summary,
              projects,
              snapshot,
              selectedProjectId: nextProjectId,
              resolve: m,
            });
            const store = useRightPanelStore.getState();
            const currentPanel = selectThreadRightPanelState(store.byThreadKey, roomPanelRef);
            const toClose = surfacesToCloseOnFolderSwitch(
              currentPanel.surfaces,
              nextCtx.diffAvailable,
            );
            if (toClose.length > 0) {
              store.closeSurfaces(roomPanelRef, toClose);
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto max-w-44"
            aria-label={gt`Active workspace folder`}
          >
            <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <SelectValue>{workspaceCtx.activeProject?.title ?? gt`Folder`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {workspaceCtx.mountedProjects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {workspaceCtx.mode !== "bound" && !archived ? (
        <Button size="compact" variant="outline" onClick={openGroupSettings}>
          <T>Bind to project</T>
        </Button>
      ) : null}
      {archived ? null : (
        <Button
          size="compact"
          variant="ghost"
          disabled={!canOperate || (summary.state.paused && legacyRoom)}
          onClick={() => void handleTogglePause()}
        >
          {summary.state.paused ? (
            <>
              <PlayIcon aria-hidden="true" />
              <T>Resume</T>
            </>
          ) : (
            <>
              <SquareIcon aria-hidden="true" />
              <T>Stop</T>
            </>
          )}
        </Button>
      )}
    </>
  );

  const rightPanel =
    current.mode === "settings" ? (
      <OrcaGroupSettingsPanel
        environmentId={props.environmentId}
        summary={summary}
        highlightMemberId={props.memberSettingsId}
        canOperate={canOperate}
        canAddMember={canInstantiate}
        canArchive={archived ? canUnarchive : canArchive}
        canDelete={canDelete}
        onBack={handleCloseGroupSettings}
        onAddMember={() => setAddMemberOpen(true)}
        onOpenMember={handleSelectMember}
        onToggleArchive={() => void handleToggleArchive()}
        onDeleteRoom={() => void handleDeleteRoom()}
      />
    ) : selectedItem !== null ? (
      <OrcaItemDetailPane
        item={selectedItem}
        showOwner
        environmentId={props.environmentId}
        threadRef={roomPanelRef}
        cwd={workspaceCtx.activeWorkspaceRoot}
        panelRoot={workspaceCtx.activeWorkspaceRoot}
        agentDirectories={() => workspaceCtx.allWorkspaceRoots}
        onBack={() => updatePanel({ selectedItemUid: null })}
        onOpenLink={handleOpenLink}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pr-2 pb-4 pl-3.5">
        <OrcaGroupPanelHeader
          needsYouCount={needsYouCount}
          filter={
            <OrcaItemsFilterMenu
              filter={current.filter}
              onFilterChange={(filter) => updatePanel({ filter })}
              members={filterMembers}
            />
          }
          onOpenSettings={() => updatePanel({ mode: "settings", selectedItemUid: null })}
        />
        {workspaceCtx.mode === "legacy-zero-folder" ? (
          <div
            data-testid="legacy-zero-folder-banner"
            className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.035] px-2.5 py-2 text-xs text-muted-foreground"
          >
            <span className="min-w-0 flex-1">
              <T>Bind this room to a project folder to browse files, diffs, and terminals.</T>
            </span>
            <Button size="micro" variant="outline" onClick={openGroupSettings}>
              <T>Bind</T>
            </Button>
          </div>
        ) : workspaceCtx.mode === "legacy-multi-folder" ? (
          <div
            data-testid="legacy-multi-folder-banner"
            className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.035] px-2.5 py-2 text-xs text-muted-foreground"
          >
            <span className="min-w-0 flex-1">
              <T>Legacy multi-folder room · Bind to project</T>
            </span>
            <Button size="micro" variant="outline" onClick={openGroupSettings}>
              <T>Bind</T>
            </Button>
          </div>
        ) : null}
        <div className="mt-2 flex flex-col gap-3.5">
          <OrcaItemsList
            scopeKey={scopeKey}
            asks={projected.asks}
            items={projected.items}
            filter={current.filter}
            showOwnerFace
            onOpenItem={(item) => updatePanel({ selectedItemUid: item.uid })}
          />
        </div>
      </div>
    );

  return (
    <>
      <OrcaWorkbenchShell
        title={summary.room.name}
        headerContent={groupHeaderContent}
        headerActions={groupHeaderActions}
        panelRef={roomPanelRef}
        diffThreadRef={workspaceCtx.diffThreadRef}
        activeProject={workspaceCtx.activeProject}
        activeWorkspaceRoot={workspaceCtx.activeWorkspaceRoot}
        filesAvailable={workspaceCtx.filesAvailable}
        diffAvailable={workspaceCtx.diffAvailable}
        terminalAvailable={workspaceCtx.terminalAvailable}
        filesDisabledReason={workspaceCtx.filesDisabledReason}
        diffDisabledReason={workspaceCtx.diffDisabledReason}
        terminalDisabledReason={workspaceCtx.terminalDisabledReason}
        onAddTerminalContext={handleInsertTerminalContext}
        defaultRightOpen
        initialCompactDrawerOpen={props.memberSettingsId !== undefined}
        drawerSyncKey={scopeKey}
        center={
          props.memberId !== undefined ? (
            <MemberSessionView
              key={`${props.environmentId}:${props.roomId}:${props.memberId}`}
              environmentId={props.environmentId}
              roomId={props.roomId}
              memberId={props.memberId}
              initialSummary={summary}
              threadId={props.threadId}
            />
          ) : (
            <OrcaGroupChatPane
              key={`${props.environmentId}:${props.roomId}`}
              environmentId={props.environmentId}
              roomId={props.roomId}
              summary={summary}
              panelRef={roomPanelRef}
              activeWorkspaceRoot={workspaceCtx.activeWorkspaceRoot}
              onOpenThread={openThreadSideBySide}
              onRegisterComposer={registerComposer}
            />
          )
        }
        rightPanel={rightPanel}
      />
      <AddMemberDialog
        environmentId={props.environmentId}
        room={summary}
        open={addMemberOpen}
        onOpenChange={setAddMemberOpen}
      />
    </>
  );
}

export function OrcaBotWorkbenchRoutePage(props?: {
  readonly initialRightView?: "items" | "settings";
}) {
  const labsEnabled = useRoomsLabsEnabled();
  const search = useSearch({ from: "/_chat/bots" });
  const params = useParams({ strict: false });
  const botId = typeof params.botId === "string" ? params.botId : "";
  const environmentId = useWorkbenchEnvironmentId(search.env);

  if (!labsEnabled) return <LabsDisabledView />;
  if (environmentId === null) return <DisconnectedEnvironmentView askedEnv={search.env} />;

  return (
    <ConnectedBotWorkbench
      environmentId={environmentId}
      botId={botId}
      initialRightView={props?.initialRightView ?? "items"}
    />
  );
}

export function OrcaBotSettingsRoutePage() {
  return <OrcaBotWorkbenchRoutePage initialRightView="settings" />;
}

export function OrcaGroupWorkbenchRoutePage() {
  const labsEnabled = useRoomsLabsEnabled();
  const search = useSearch({ from: "/_chat/rooms" });
  const params = useParams({ from: "/_chat/rooms/$roomId" });
  const environmentId = useWorkbenchEnvironmentId(search.env);

  if (!labsEnabled) return <LabsDisabledView />;
  if (environmentId === null) return <DisconnectedEnvironmentView askedEnv={search.env} />;

  return (
    <ConnectedGroupWorkbench
      environmentId={environmentId}
      roomId={RoomId.make(params.roomId)}
      memberId={search.member}
      threadId={search.thread}
      memberSettingsId={search.memberSettings}
    />
  );
}
