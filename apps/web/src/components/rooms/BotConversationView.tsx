// 职责：Bot 主独立会话窗口：按 Bot id 读取配置与记事，渲染线程历史并通过 bots.sendMessage 发送。
// 边界：只调用 bots.get / bots.listNotes / bots.sendMessage；不创建房间，不轮询。
// 不变量：发送中禁止重复提交；失败保留草稿并显示原因。
import type { EnvironmentId, ThreadId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, T, useMessages } from "gt-react";
import * as Option from "effect/Option";
import { PanelRightIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { useObservedWidth, ROOM_COMPACT_MAX_WIDTH } from "../../hooks/useObservedWidth";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { BotMemoryEditor } from "./BotMemoryEditor";
import { botEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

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
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const [rootRef, compactLayout] = useObservedWidth<HTMLDivElement>(ROOM_COMPACT_MAX_WIDTH);
  const [notesOpen, setNotesOpen] = useState(false);
  const notesDrawerId = useId();
  const notesToggleRef = useRef<HTMLButtonElement | null>(null);
  const notesPanelRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const bot = botQuery.data;
  const threadState = useEnvironmentThread(
    props.environmentId,
    (bot?.standaloneThreadId ?? null) as ThreadId | null,
  );
  const sendMessage = useAtomCommand(botEnvironment.sendMessage, { reportFailure: false });
  const canSend = useAtomValue(
    botEnvironment.sendMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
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

  const send = async () => {
    const text = local.draft.trim();
    if (text.length === 0 || local.sending || !canSend) return;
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

  const messages = Option.getOrNull(threadState.data)?.messages ?? [];
  const visibleMessages = messages.filter((message) => message.role !== "system");

  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1">
      <div inert={compactLayout && notesOpen} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="min-w-0 flex-1 truncate font-semibold text-lg outline-none"
          >
            {bot.name}
          </h2>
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
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-4">
          {visibleMessages.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              <T>No messages yet.</T>
            </p>
          ) : (
            visibleMessages.map((message) => (
              <div
                key={message.id}
                className="rounded-md border border-border/60 bg-muted/20 px-3 py-2"
              >
                <span className="font-medium text-xs">
                  {message.role === "user" ? m(msg("You")) : bot.name}
                </span>
                <p className="whitespace-pre-wrap break-words text-sm">{message.text}</p>
              </div>
            ))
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
              disabled={local.sending}
              aria-label={m(msg`Message ${{ name: bot.name }}`)}
              placeholder={m(msg("Send this Bot a message."))}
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
              disabled={!canSend || local.sending || local.draft.trim().length === 0}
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
            onClick={() => setNotesOpen(false)}
          >
            <aside
              ref={notesPanelRef}
              id={notesDrawerId}
              role="dialog"
              aria-modal="true"
              aria-label={m(msg("Bot notes"))}
              tabIndex={-1}
              className="flex h-full w-80 max-w-[92%] flex-col overflow-y-auto border-s border-border/60 bg-background p-3 shadow-2xl outline-none"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex justify-end">
                <Button size="compact" variant="ghost" onClick={() => setNotesOpen(false)}>
                  <T>Close</T>
                </Button>
              </div>
              <BotMemoryEditor environmentId={props.environmentId} botId={props.botId} />
            </aside>
          </div>
        ) : null
      ) : (
        <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-s border-border/60 p-3">
          <BotMemoryEditor environmentId={props.environmentId} botId={props.botId} />
        </aside>
      )}
    </div>
  );
}
