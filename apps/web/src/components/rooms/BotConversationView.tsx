// 职责：Bot 主独立会话窗口：按 Bot id 读取配置与记事，渲染线程历史并通过 bots.sendMessage 发送；提供设置直达与删除/恢复操作。
// 边界：只调用 bots.get / bots.listNotes / bots.sendMessage / bots.remove / bots.restore；不创建房间，不轮询。
// 不变量：发送中禁止重复提交；失败保留草稿并显示原因；已删 Bot 展示横幅并禁用发送框。
import type { EnvironmentId, ThreadId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import * as Option from "effect/Option";
import {
  ArchiveRestoreIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  SettingsIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useObservedWidth, ROOM_COMPACT_MAX_WIDTH } from "../../hooks/useObservedWidth";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { BotMemoryEditor } from "./BotMemoryEditor";
import { RoomFilePreviewPane, type RoomFilePreviewTarget } from "./RoomFilePreviewPane";
import { botEnvironment, roomEnvironment } from "./roomAtoms";
import { memberAvatarInitial, memberAvatarTone } from "./roomBubble.logic";
import { roomCommandFailure } from "./roomCommandResult";
import { formatQuotedFileSnippet, type RoomFileQuoteSelection } from "./roomFilePath.logic";

const ALWAYS_ALLOWED = Atom.make(true);

interface ConversationState {
  readonly draft: string;
  readonly sending: boolean;
  readonly error: string | null;
}

const EMPTY_STATE: ConversationState = { draft: "", sending: false, error: null };

export function BotConversationView(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const [rootRef, compactLayout] = useObservedWidth<HTMLDivElement>(ROOM_COMPACT_MAX_WIDTH);
  const [notesOpen, setNotesOpen] = useState(false);
  const [filePreviewTarget, setFilePreviewTarget] = useState<RoomFilePreviewTarget | null>(null);
  const filePreviewRequestIdRef = useRef(0);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const notesDrawerId = useId();
  const notesToggleRef = useRef<HTMLButtonElement | null>(null);
  const notesPanelRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment?.list
      ? roomEnvironment.list({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const bot = botQuery.data;
  const threadState = useEnvironmentThread(
    props.environmentId,
    (bot?.standaloneThreadId ?? null) as ThreadId | null,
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
    readonly state: ConversationState;
  }>(() => ({ scope: scopeKey, state: EMPTY_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_STATE;
  const activeScopeRef = useRef(scopeKey);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores late async results after the window switches Bot
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- focuses the notes drawer on open, traps Tab/Escape, and restores trigger focus
  useEffect(() => {
    if (!compactLayout || !notesOpen) return;
    const panel = notesPanelRef.current;
    if (panel === null) return;
    const document = panel.ownerDocument;
    const previousFocus = document.activeElement;
    panel.focus();
    const focusableElements = () => [
      ...panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setNotesOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown);
      if (
        previousFocus !== null &&
        isElementOfAnyWindow(previousFocus) &&
        previousFocus.isConnected &&
        "focus" in previousFocus &&
        typeof previousFocus.focus === "function"
      ) {
        previousFocus.focus();
      } else {
        (notesToggleRef.current ?? headingRef.current)?.focus();
      }
    };
  }, [compactLayout, notesOpen, ownerWindow]);

  const update = (patch: Partial<ConversationState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_STATE;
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
  const standaloneThreadProjectId = Option.getOrNull(threadState.data)?.thread?.projectId ?? null;
  const botWorkspaceRoot =
    standaloneThreadProjectId === null
      ? undefined
      : snapshot?.projects.find((project) => project.id === standaloneThreadProjectId)
          ?.workspaceRoot;
  const openFileInBotDrawer =
    botWorkspaceRoot === undefined
      ? undefined
      : (target: {
          readonly path: string;
          readonly line?: number | undefined;
          readonly endLine?: number | undefined;
        }) => {
          filePreviewRequestIdRef.current += 1;
          setFilePreviewTarget({
            path: target.path,
            ...(target.line === undefined ? {} : { line: target.line }),
            ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
            requestId: filePreviewRequestIdRef.current,
          });
          setNotesOpen(true);
        };
  const quoteIntoBotDraft = (quote: RoomFileQuoteSelection) => {
    const snippet = formatQuotedFileSnippet(quote);
    const separator = local.draft.trim().length > 0 ? "\n\n" : "";
    update({ draft: `${local.draft.trimEnd()}${separator}${snippet}\n` });
  };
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

  const send = async () => {
    const text = local.draft.trim();
    if (text.length === 0 || local.sending || !canSend || isDeleted) return;
    const submitScope = scopeKey;
    update({ sending: true, error: null });
    const result = await sendMessage({
      environmentId: props.environmentId,
      input: { botId: props.botId, text },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      update({ sending: false, error: failure });
      return;
    }
    update({ sending: false, draft: "" });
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
    update({ error: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      update({ error: failure });
      return;
    }
    roomsQuery?.refresh();
  };

  const restoreNow = async () => {
    if (!canRestore || lifecycleBusy) return;
    setLifecycleBusy(true);
    update({ error: null });
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) update({ error: failure });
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
    update({ error: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      update({ error: failure });
      return;
    }
    roomsQuery?.refresh();
    void navigate({ to: "/bots", search: { env: props.environmentId }, replace: true });
  };

  const messages = Option.getOrNull(threadState.data)?.messages ?? [];
  const visibleMessages = messages.filter((message) => message.role !== "system");

  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1">
      <div inert={compactLayout && notesOpen} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="min-w-0 truncate font-semibold text-lg outline-none"
            >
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
            {compactLayout ? (
              <Button
                ref={notesToggleRef}
                size="compact"
                variant={notesOpen ? "secondary" : "outline"}
                aria-expanded={notesOpen}
                aria-controls={notesOpen ? notesDrawerId : undefined}
                aria-label={m(msg("Bot notes"))}
                title={m(msg("Bot notes"))}
                onClick={() => setNotesOpen((open) => !open)}
              >
                <PanelRightIcon aria-hidden />
                <span className="sr-only">
                  <T>Bot notes</T>
                </span>
              </Button>
            ) : null}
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
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4">
          {visibleMessages.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              <T>No messages yet.</T>
            </p>
          ) : (
            visibleMessages.map((message) => {
              const isUser = message.role === "user";
              return (
                <div
                  key={message.id}
                  data-message-side={isUser ? "right" : "left"}
                  className={cn("flex w-full", isUser ? "justify-end" : "justify-start")}
                >
                  <div
                    className={cn(
                      "flex min-w-0 items-start gap-2.5",
                      isUser
                        ? "max-w-[min(78%,42rem)] flex-row-reverse"
                        : "max-w-[min(85%,48rem)] flex-row",
                    )}
                  >
                    {isUser ? (
                      <span
                        aria-hidden
                        className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary"
                      >
                        <UserIcon className="size-4" />
                      </span>
                    ) : (
                      <span
                        aria-hidden
                        className={cn(
                          "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full font-semibold text-xs",
                          memberAvatarTone(bot.botId),
                        )}
                      >
                        {memberAvatarInitial(bot.name)}
                      </span>
                    )}
                    <div
                      className={cn(
                        "flex min-w-0 flex-1 flex-col gap-1",
                        isUser ? "items-end" : "items-start",
                      )}
                    >
                      <span className="font-medium text-muted-foreground text-xs">
                        {isUser ? m(msg("You")) : bot.name}
                      </span>
                      <div
                        className={cn(
                          "min-w-0 max-w-full border px-3.5 py-2 text-foreground",
                          isUser
                            ? "rounded-2xl rounded-tr-sm border-primary/20 bg-primary/10"
                            : "rounded-2xl rounded-tl-sm border-border/70 bg-card shadow-2xs",
                        )}
                      >
                        <ChatMarkdown
                          text={message.text}
                          cwd={botWorkspaceRoot}
                          environmentId={props.environmentId}
                          isStreaming={message.streaming === true}
                          streamingId={message.id}
                          mentionNames={[bot.name]}
                          onOpenFileInPanel={openFileInBotDrawer}
                          className="text-foreground"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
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
              disabled={local.sending || isDeleted}
              aria-label={m(msg`Message ${{ name: bot.name }}`)}
              placeholder={
                isDeleted
                  ? m(msg("Restore this Bot to send a message."))
                  : m(msg("Send this Bot a message."))
              }
              onChange={(event) => update({ draft: event.currentTarget.value })}
              onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <Button
              size="sm"
              onClick={() => void send()}
              disabled={!canSend || isDeleted || local.sending || local.draft.trim().length === 0}
            >
              <T>Send</T>
            </Button>
          </div>
        </div>
      </div>
      {compactLayout ? (
        notesOpen ? (
          <div
            className="absolute inset-0 z-20 flex justify-end bg-background/40"
            onClick={() => {
              setNotesOpen(false);
              setFilePreviewTarget(null);
            }}
          >
            <aside
              ref={notesPanelRef}
              id={notesDrawerId}
              role="dialog"
              aria-modal="true"
              aria-label={filePreviewTarget !== null ? m(msg("File preview")) : m(msg("Bot notes"))}
              tabIndex={-1}
              className="flex h-full w-[min(36rem,92%)] max-w-full flex-col overflow-hidden border-s border-border/60 bg-background shadow-2xl outline-none"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
                <span className="font-medium text-xs">
                  {filePreviewTarget !== null ? <T>File preview</T> : <T>Notes</T>}
                </span>
                <div className="flex items-center gap-1">
                  {filePreviewTarget !== null ? (
                    <Button
                      size="compact"
                      variant="ghost"
                      onClick={() => setFilePreviewTarget(null)}
                    >
                      <T>Notes</T>
                    </Button>
                  ) : null}
                  <Button
                    size="compact"
                    variant="ghost"
                    onClick={() => {
                      setNotesOpen(false);
                      setFilePreviewTarget(null);
                    }}
                  >
                    <T>Close</T>
                  </Button>
                </div>
              </div>
              {filePreviewTarget !== null ? (
                <RoomFilePreviewPane
                  environmentId={props.environmentId}
                  cwd={botWorkspaceRoot}
                  target={filePreviewTarget}
                  onQuoteSelection={!isDeleted && canSend ? quoteIntoBotDraft : undefined}
                  onOpenFileInPanel={openFileInBotDrawer}
                />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto p-3">
                  <BotMemoryEditor
                    environmentId={props.environmentId}
                    botId={props.botId}
                    readOnly={isDeleted}
                  />
                </div>
              )}
            </aside>
          </div>
        ) : null
      ) : filePreviewTarget !== null ? (
        <aside className="flex w-[min(36rem,46vw)] min-w-80 shrink-0 flex-col overflow-hidden border-s border-border/60 bg-background">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
            <span className="font-medium text-xs">
              <T>File preview</T>
            </span>
            <Button size="compact" variant="ghost" onClick={() => setFilePreviewTarget(null)}>
              <T>Back to notes</T>
            </Button>
          </div>
          <RoomFilePreviewPane
            environmentId={props.environmentId}
            cwd={botWorkspaceRoot}
            target={filePreviewTarget}
            onQuoteSelection={!isDeleted && canSend ? quoteIntoBotDraft : undefined}
            onOpenFileInPanel={openFileInBotDrawer}
          />
        </aside>
      ) : (
        <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-s border-border/60 p-3">
          <BotMemoryEditor
            environmentId={props.environmentId}
            botId={props.botId}
            readOnly={isDeleted}
          />
        </aside>
      )}
    </div>
  );
}
