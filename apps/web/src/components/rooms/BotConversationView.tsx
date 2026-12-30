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
import {
  buildBotMemoryExtensionTarget,
  createBotChatAdapter,
} from "../../harness/adapters/botChatAdapter";
import { registerDefaultHarnessExtensions } from "../../harness";
import {
  BOT_MEMORY_EXTENSION_ID,
  botMemorySurfaceId,
} from "../../harness/inspector/BotMemoryPanel";
import { RightPanelExtensionHost } from "../../harness/registries/rightPanelRegistry";
import { useObservedWidth, ROOM_COMPACT_MAX_WIDTH } from "../../hooks/useObservedWidth";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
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

interface InitialConversationState {
  readonly draft: string;
  readonly sending: boolean;
  readonly error: string | null;
}

const EMPTY_INITIAL_STATE: InitialConversationState = { draft: "", sending: false, error: null };

export function BotConversationView(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const [rootRef, compactLayout] = useObservedWidth<HTMLDivElement>(ROOM_COMPACT_MAX_WIDTH);
  const [preThreadMemoryOpen, setPreThreadMemoryOpen] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment?.list
      ? roomEnvironment.list({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const bot = botQuery.data;
  const standaloneThreadId = bot?.standaloneThreadId ?? null;
  const standaloneThreadRef =
    standaloneThreadId === null ? null : scopeThreadRef(props.environmentId, standaloneThreadId);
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
  const scopeKey = `${props.environmentId}\u0000${props.botId}`;
  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: InitialConversationState;
  }>(() => ({ scope: scopeKey, state: EMPTY_INITIAL_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_INITIAL_STATE;
  const activeScopeRef = useRef(scopeKey);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores late async results after the window switches Bot
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const updateInitialState = (patch: Partial<InitialConversationState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_INITIAL_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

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
      ? preThreadMemoryOpen
      : rightPanelState.isOpen && rightPanelState.activeSurfaceId === memorySurfaceId;
  const memoryTabTitle = m(msg("Bot notes"));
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
      setPreThreadMemoryOpen((open) => !open);
      return;
    }
    const store = useRightPanelStore.getState();
    if (memoryPanelOpen) {
      store.setMaximized(standaloneThreadRef, false);
      store.close(standaloneThreadRef);
      return;
    }
    store.openExtensionSurface(
      standaloneThreadRef,
      buildBotMemoryExtensionTarget({
        botId: bot.botId,
        environmentId: props.environmentId,
        title: memoryTabTitle,
        readOnly: isDeleted,
      }),
    );
  };

  const sendInitialMessage = async () => {
    const text = local.draft.trim();
    if (text.length === 0 || local.sending || !canSend || isDeleted) return;
    const submitScope = scopeKey;
    updateInitialState({ sending: true, error: null });
    const result = await sendMessage({
      environmentId: props.environmentId,
      input: { botId: props.botId, text },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateInitialState({ sending: false, error: failure });
      return;
    }
    updateInitialState({ sending: false, draft: "" });
    botQuery.refresh();
  };

  const softDeleteNow = async () => {
    if (!canRemove || lifecycleBusy) return;
    const confirmMessage =
      activeRoomCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: activeRoomCount }, { one: part`${{ count: activeRoomCount }} active room`, other: part`${{ count: activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setLifecycleBusy(true);
    setLifecycleError(null);
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setLifecycleError(failure);
      return;
    }
    roomsQuery?.refresh();
  };

  const restoreNow = async () => {
    if (!canRestore || lifecycleBusy) return;
    setLifecycleBusy(true);
    setLifecycleError(null);
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setLifecycleError(failure);
  };

  const hardDeleteNow = async () => {
    if (!canRemove || lifecycleBusy) return;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setLifecycleBusy(true);
    setLifecycleError(null);
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setLifecycleError(failure);
      return;
    }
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

  const preThreadMemorySurface = {
    id: memorySurfaceId,
    kind: "extension" as const,
    extensionId: BOT_MEMORY_EXTENSION_ID,
    title: memoryTabTitle,
    params: {
      botId: bot.botId,
      environmentId: props.environmentId,
      ...(isDeleted ? { readOnly: "true" } : {}),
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
                  disabled={lifecycleBusy || (!canRemove && !canRestore)}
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
                    disabled={!canRestore || lifecycleBusy}
                    onClick={() => void restoreNow()}
                  >
                    <ArchiveRestoreIcon aria-hidden />
                    <T>Restore</T>
                  </MenuItem>
                  <MenuItem
                    variant="destructive"
                    disabled={!canRemove || lifecycleBusy}
                    onClick={() => void hardDeleteNow()}
                  >
                    <Trash2Icon aria-hidden />
                    <T>Delete permanently</T>
                  </MenuItem>
                </>
              ) : (
                <MenuItem
                  variant="destructive"
                  disabled={!canRemove || lifecycleBusy}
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
              disabled={!canRestore || lifecycleBusy}
              onClick={() => void restoreNow()}
            >
              <ArchiveRestoreIcon aria-hidden />
              <T>Restore</T>
            </Button>
            <Button
              type="button"
              size="compact"
              variant="destructive-outline"
              disabled={!canRemove || lifecycleBusy}
              onClick={() => void hardDeleteNow()}
            >
              <Trash2Icon aria-hidden />
              <T>Delete permanently</T>
            </Button>
          </div>
        </div>
      ) : null}
      {lifecycleError === null ? null : (
        <p role="alert" className="border-b border-border/60 px-4 py-2 text-destructive text-xs">
          {lifecycleError}
        </p>
      )}
      {standaloneThreadId !== null ? (
        <div className="flex min-h-0 min-w-0 flex-1">
          <ChatView
            environmentId={props.environmentId}
            threadId={standaloneThreadId}
            routeKind="server"
            reserveTitleBarControlInset={false}
            composerDisabledReason={composerDisabledReason}
            conversationAdapter={botAdapter}
          />
        </div>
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
                  onChange={(event) => updateInitialState({ draft: event.currentTarget.value })}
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
          {preThreadMemoryOpen ? (
            <aside
              aria-label={memoryTabTitle}
              className="flex w-80 max-w-full shrink-0 flex-col overflow-hidden border-s border-border/60 bg-background"
            >
              <RightPanelExtensionHost
                surface={preThreadMemorySurface}
                threadRef={scopeThreadRef(props.environmentId, ThreadId.make(`bot:${bot.botId}`))}
                environmentId={props.environmentId}
                visible
                onClose={() => setPreThreadMemoryOpen(false)}
              />
            </aside>
          ) : null}
        </div>
      )}
    </div>
  );
}
