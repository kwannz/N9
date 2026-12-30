// 职责：Bot 主独立会话窗口：已有 standaloneThreadId 时直接复用 ChatView 与右侧 harness:bot-memory Extension Tab；首条消息前提供欢迎发送框懒建线程。
// 边界：只调用 bots.get / bots.sendMessage / bots.remove / bots.restore 与 rooms.list；不复制消息列表或手写记忆抽屉。
// 不变量：发送中禁止重复提交；失败保留草稿并显示原因；已删 Bot 展示横幅并禁用发送。
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { ThreadId, type EnvironmentId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArchiveRestoreIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { RightPanelExtensionHost } from "../../extensions/rightPanelRegistry";
import {
  buildBotMemoryExtensionTarget,
  createBotChatAdapter,
} from "../../harness/adapters/botChatAdapter";
import { registerDefaultHarnessExtensions } from "../../harness";
import {
  BOT_MEMORY_EXTENSION_ID,
  botMemorySurfaceId,
} from "../../harness/inspector/BotMemoryPanel";
import { useObservedWidth, ROOM_COMPACT_MAX_WIDTH } from "../../hooks/useObservedWidth";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatView from "../ChatView";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { botEnvironment, roomEnvironment } from "./roomAtoms";
import { memberAvatarInitial, memberAvatarTone } from "./roomBubble.logic";
import { roomCommandFailure } from "./roomCommandResult";

const ALWAYS_ALLOWED = Atom.make(true);

interface BotViewLocalState {
  readonly draft: string;
  readonly sending: boolean;
  readonly error: string | null;
  readonly preThreadMemoryOpen: boolean;
  readonly pendingThreadId: ThreadId | null;
  readonly lifecycleBusy: boolean;
  readonly lifecycleError: string | null;
}

const EMPTY_LOCAL_STATE: BotViewLocalState = {
  draft: "",
  sending: false,
  error: null,
  preThreadMemoryOpen: false,
  pendingThreadId: null,
  lifecycleBusy: false,
  lifecycleError: null,
};

function extractCreatedThreadId(value: unknown): ThreadId | null {
  if (typeof value !== "object" || value === null || !("threadId" in value)) return null;
  const threadId = (value as { readonly threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 ? ThreadId.make(threadId) : null;
}

export function BotConversationView(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const [rootRef, compactLayout] = useObservedWidth<HTMLDivElement>(ROOM_COMPACT_MAX_WIDTH);
  const scopeKey = `${props.environmentId}\u0000${props.botId}`;
  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: BotViewLocalState;
  }>(() => ({ scope: scopeKey, state: EMPTY_LOCAL_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_LOCAL_STATE;
  const activeScopeRef = useRef(scopeKey);
  const initialSendInFlightScopeRef = useRef<string | null>(null);
  const migratedPreThreadMemoryKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores late async results after the window switches Bot
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment?.list
      ? roomEnvironment.list({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const bot = botQuery.data;
  const effectiveThreadId = bot?.standaloneThreadId ?? local.pendingThreadId;
  const standaloneThreadRef =
    effectiveThreadId === null ? null : scopeThreadRef(props.environmentId, effectiveThreadId);
  const threadShell = useQuietThreadShell(standaloneThreadRef);
  const threadProjection = useQuietThreadProjection(standaloneThreadRef);
  const threadReady = threadShell !== null || threadProjection?.projection != null;
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, standaloneThreadRef),
  );
  const sendMessage = useAtomCommand(botEnvironment.sendMessage, { reportFailure: false });
  const removeBot = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const restoreBot = useAtomCommand(botEnvironment.restore, { reportFailure: false });
  const canSend = useAtomValue(
    botEnvironment.sendMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    botEnvironment.remove?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRestore = useAtomValue(
    botEnvironment.restore?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const memoryTabTitle = m(msg("Bot notes"));

  const updateLocalState = (patch: Partial<BotViewLocalState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_LOCAL_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- migrates an open pre-thread memory panel into rightPanelStore when standaloneThreadId arrives
  useEffect(() => {
    if (effectiveThreadId === null || !local.preThreadMemoryOpen || bot === null) return;
    const migrationKey = `${scopeKey}\u0000${effectiveThreadId}`;
    if (migratedPreThreadMemoryKeyRef.current === migrationKey) return;
    migratedPreThreadMemoryKeyRef.current = migrationKey;
    registerDefaultHarnessExtensions();
    useRightPanelStore.getState().openExtensionSurface(
      scopeThreadRef(props.environmentId, effectiveThreadId),
      buildBotMemoryExtensionTarget({
        botId: bot.botId,
        environmentId: props.environmentId,
        title: memoryTabTitle,
      }),
    );
  }, [
    bot,
    effectiveThreadId,
    local.preThreadMemoryOpen,
    memoryTabTitle,
    props.environmentId,
    scopeKey,
  ]);

  if (botQuery.error !== null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="alert" className="max-w-sm text-destructive text-sm">
          {botQuery.error}
        </p>
        <Button size="compact" variant="outline" onClick={() => botQuery.refresh()}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  if (bot === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="status" className="max-w-sm text-muted-foreground text-sm">
          {botQuery.isPending ? <T>Loading Bot…</T> : <T>That Bot is not available.</T>}
        </p>
      </div>
    );
  }

  const isDeleted = bot.status === "deleted";
  const memorySurfaceId = botMemorySurfaceId(bot.botId);
  const memoryPanelOpen =
    standaloneThreadRef === null
      ? local.preThreadMemoryOpen
      : rightPanelState.isOpen && rightPanelState.activeSurfaceId === memorySurfaceId;
  const activeRoomCount = (roomsQuery?.data?.rooms ?? []).filter(
    (summary) =>
      summary.room.archivedAt === null &&
      summary.members.some(
        (member) =>
          member.kind === "bot" &&
          member.status !== "removed" &&
          (member.sourceBotId === bot.botId || member.botId === bot.botId),
      ),
  ).length;

  const toggleMemoryPanel = () => {
    registerDefaultHarnessExtensions();
    if (standaloneThreadRef === null) {
      updateLocalState({ preThreadMemoryOpen: !local.preThreadMemoryOpen });
      return;
    }
    const store = useRightPanelStore.getState();
    if (memoryPanelOpen) {
      store.closeSurface(standaloneThreadRef, memorySurfaceId);
      return;
    }
    store.openExtensionSurface(
      standaloneThreadRef,
      buildBotMemoryExtensionTarget({
        botId: bot.botId,
        environmentId: props.environmentId,
        title: memoryTabTitle,
      }),
    );
  };

  const sendInitialMessage = async () => {
    const text = local.draft.trim();
    if (
      text.length === 0 ||
      local.sending ||
      initialSendInFlightScopeRef.current === scopeKey ||
      !canSend ||
      isDeleted
    ) {
      return;
    }
    const submitScope = scopeKey;
    const migrateMemory = local.preThreadMemoryOpen;
    initialSendInFlightScopeRef.current = submitScope;
    updateLocalState({ sending: true, error: null });
    const result = await sendMessage({
      environmentId: props.environmentId,
      input: { botId: props.botId, text },
    }).finally(() => {
      if (initialSendInFlightScopeRef.current === submitScope) {
        initialSendInFlightScopeRef.current = null;
      }
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocalState({ sending: false, error: failure });
      return;
    }
    const createdThreadId = result._tag === "Success" ? extractCreatedThreadId(result.value) : null;
    if (createdThreadId !== null && migrateMemory) {
      registerDefaultHarnessExtensions();
      useRightPanelStore.getState().openExtensionSurface(
        scopeThreadRef(props.environmentId, createdThreadId),
        buildBotMemoryExtensionTarget({
          botId: bot.botId,
          environmentId: props.environmentId,
          title: memoryTabTitle,
        }),
      );
    }
    updateLocalState({
      sending: false,
      draft: "",
      ...(createdThreadId === null
        ? {}
        : {
            pendingThreadId: createdThreadId,
            preThreadMemoryOpen: false,
          }),
    });
    botQuery.refresh();
  };

  const softDeleteNow = async () => {
    if (!canRemove || local.lifecycleBusy) return;
    const confirmMessage =
      activeRoomCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: activeRoomCount }, { one: part`${{ count: activeRoomCount }} active room`, other: part`${{ count: activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const submitScope = scopeKey;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed || activeScopeRef.current !== submitScope) return;
    updateLocalState({ lifecycleBusy: true, lifecycleError: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    updateLocalState({ lifecycleBusy: false, lifecycleError: failure });
    if (failure === null) roomsQuery?.refresh();
  };

  const restoreNow = async () => {
    if (!canRestore || local.lifecycleBusy) return;
    const submitScope = scopeKey;
    updateLocalState({ lifecycleBusy: true, lifecycleError: null });
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    updateLocalState({ lifecycleBusy: false, lifecycleError: failure });
  };

  const hardDeleteNow = async () => {
    if (!canRemove || local.lifecycleBusy) return;
    const submitScope = scopeKey;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed || activeScopeRef.current !== submitScope) return;
    updateLocalState({ lifecycleBusy: true, lifecycleError: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    updateLocalState({ lifecycleBusy: false, lifecycleError: failure });
    if (failure !== null) return;
    roomsQuery?.refresh();
    void navigate({ to: "/bots", search: { env: props.environmentId }, replace: true });
  };

  const composerDisabledReason = isDeleted
    ? gt`Restore this Bot to send a message.`
    : !canSend
      ? gt`This connection cannot send messages to this Bot.`
      : null;

  const botAdapter = createBotChatAdapter({
    environmentId: props.environmentId,
    botId: props.botId,
    sendMessage,
  });

  const inlineMemorySurface = {
    id: memorySurfaceId,
    kind: "extension" as const,
    extensionId: BOT_MEMORY_EXTENSION_ID,
    title: memoryTabTitle,
    params: {
      botId: bot.botId,
      environmentId: props.environmentId,
    },
  };

  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            aria-hidden
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-full font-semibold text-xs",
              memberAvatarTone(bot.botId),
            )}
          >
            {memberAvatarInitial(bot.name)}
          </span>
          <h2 tabIndex={-1} className="min-w-0 truncate font-semibold text-lg outline-none">
            {bot.name}
          </h2>
          {isDeleted ? (
            <span className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-3xs font-medium text-destructive">
              <T>Deleted</T>
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="compact"
            variant={memoryPanelOpen ? "secondary" : "outline"}
            aria-pressed={memoryPanelOpen}
            aria-label={memoryTabTitle}
            title={memoryTabTitle}
            onClick={toggleMemoryPanel}
          >
            <PanelRightIcon aria-hidden />
            <span className={compactLayout ? "sr-only" : undefined}>
              <T>Bot notes</T>
            </span>
          </Button>
          <Button
            size="compact"
            variant="outline"
            aria-label={gt`Bot settings`}
            title={gt`Bot settings`}
            render={
              <Link
                to="/bots/$botId/settings"
                params={{ botId: bot.botId }}
                search={{ env: props.environmentId }}
              />
            }
          >
            <SettingsIcon aria-hidden />
            <span className={compactLayout ? "sr-only" : undefined}>
              <T>Settings</T>
            </span>
          </Button>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="compact"
                  variant="outline"
                  aria-label={gt`More Bot actions`}
                  title={gt`More Bot actions`}
                  disabled={local.lifecycleBusy || (!canRemove && !canRestore)}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden />
              <span className="sr-only">
                <T>More Bot actions</T>
              </span>
            </MenuTrigger>
            <MenuPopup align="end">
              {isDeleted ? (
                <>
                  <MenuItem
                    disabled={!canRestore || local.lifecycleBusy}
                    onClick={() => void restoreNow()}
                  >
                    <ArchiveRestoreIcon aria-hidden />
                    <T>Restore</T>
                  </MenuItem>
                  <MenuItem
                    variant="destructive"
                    disabled={!canRemove || local.lifecycleBusy}
                    onClick={() => void hardDeleteNow()}
                  >
                    <Trash2Icon aria-hidden />
                    <T>Delete permanently</T>
                  </MenuItem>
                </>
              ) : (
                <MenuItem
                  variant="destructive"
                  disabled={!canRemove || local.lifecycleBusy}
                  onClick={() => void softDeleteNow()}
                >
                  <Trash2Icon aria-hidden />
                  <T>Delete Bot</T>
                </MenuItem>
              )}
            </MenuPopup>
          </Menu>
        </div>
      </div>
      {isDeleted ? (
        <div
          role="status"
          data-testid="deleted-bot-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-xs"
        >
          <span className="text-destructive">
            <T>This Bot has been deleted. Restore it to send new messages.</T>
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="compact"
              disabled={!canRestore || local.lifecycleBusy}
              onClick={() => void restoreNow()}
            >
              <ArchiveRestoreIcon aria-hidden />
              <T>Restore</T>
            </Button>
            <Button
              type="button"
              size="compact"
              variant="destructive-outline"
              disabled={!canRemove || local.lifecycleBusy}
              onClick={() => void hardDeleteNow()}
            >
              <Trash2Icon aria-hidden />
              <T>Delete permanently</T>
            </Button>
          </div>
        </div>
      ) : null}
      {local.lifecycleError === null ? null : (
        <p role="alert" className="border-b border-border/60 px-4 py-2 text-destructive text-xs">
          {local.lifecycleError}
        </p>
      )}
      {effectiveThreadId !== null ? (
        threadReady ? (
          <div className="flex min-h-0 min-w-0 flex-1">
            <ChatView
              environmentId={props.environmentId}
              threadId={effectiveThreadId}
              routeKind="server"
              reserveTitleBarControlInset={false}
              composerDisabledReason={composerDisabledReason}
              conversationAdapter={botAdapter}
            />
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1">
            <div
              data-testid="bot-thread-loading"
              className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-8 text-center"
            >
              <p role="status" className="text-muted-foreground text-sm">
                <T>Loading conversation…</T>
              </p>
            </div>
            {memoryPanelOpen && standaloneThreadRef !== null ? (
              <aside
                aria-label={memoryTabTitle}
                className="flex w-80 max-w-full shrink-0 flex-col overflow-hidden border-s border-border/60 bg-background"
              >
                <RightPanelExtensionHost
                  surface={inlineMemorySurface}
                  threadRef={standaloneThreadRef}
                  environmentId={props.environmentId}
                  visible
                  onClose={() =>
                    useRightPanelStore.getState().closeSurface(standaloneThreadRef, memorySurfaceId)
                  }
                />
              </aside>
            ) : null}
          </div>
        )
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1">
          <div data-testid="bot-initial-composer" className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <span
                aria-hidden
                className={cn(
                  "flex size-12 items-center justify-center rounded-full font-semibold text-base",
                  memberAvatarTone(bot.botId),
                )}
              >
                {memberAvatarInitial(bot.name)}
              </span>
              <p className="font-medium text-sm">
                <T>
                  Start a conversation with <Var>{bot.name}</Var>
                </T>
              </p>
              <p className="max-w-sm text-muted-foreground text-xs">
                <T>Sending your first message creates a conversation thread for this Bot.</T>
              </p>
            </div>
            <div className="flex shrink-0 flex-col gap-2 border-t border-border/60 p-3">
              {local.error === null ? null : (
                <p role="alert" className="text-sm text-destructive">
                  {local.error}
                </p>
              )}
              <div className="flex min-w-0 items-end gap-2">
                <Textarea
                  className="min-w-0 flex-1"
                  rows={2}
                  value={local.draft}
                  disabled={local.sending || isDeleted || !canSend}
                  aria-label={m(msg`Message ${{ name: bot.name }}`)}
                  placeholder={
                    isDeleted
                      ? m(msg("Restore this Bot to send a message."))
                      : m(msg("Send this Bot a message."))
                  }
                  onChange={(event) => updateLocalState({ draft: event.currentTarget.value })}
                  onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void sendInitialMessage();
                    }
                  }}
                />
                <Button
                  size="sm"
                  onClick={() => void sendInitialMessage()}
                  disabled={
                    !canSend || isDeleted || local.sending || local.draft.trim().length === 0
                  }
                >
                  <T>Send</T>
                </Button>
              </div>
            </div>
          </div>
          {local.preThreadMemoryOpen ? (
            <aside
              aria-label={memoryTabTitle}
              className="flex w-80 max-w-full shrink-0 flex-col overflow-hidden border-s border-border/60 bg-background"
            >
              <RightPanelExtensionHost
                surface={inlineMemorySurface}
                threadRef={scopeThreadRef(props.environmentId, ThreadId.make(`bot:${bot.botId}`))}
                environmentId={props.environmentId}
                visible
                onClose={() => updateLocalState({ preThreadMemoryOpen: false })}
              />
            </aside>
          ) : null}
        </div>
      )}
    </div>
  );
}
