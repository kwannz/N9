// 职责：Bot 主独立会话窗口：按 Bot id 读取配置与记事，渲染线程历史并通过 bots.sendMessage 发送。
// 边界：只调用 bots.get / bots.listNotes / bots.sendMessage；不创建房间，不轮询。
// 不变量：发送中禁止重复提交；失败保留草稿并显示原因。
import type { EnvironmentId, ThreadId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, T, useMessages } from "gt-react";
import * as Option from "effect/Option";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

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
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="border-b border-border/60 px-4 py-3">
          <h2 className="truncate font-semibold text-lg">{bot.name}</h2>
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
          <Textarea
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
      <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-s border-border/60 p-3">
        <BotMemoryEditor environmentId={props.environmentId} botId={props.botId} />
      </aside>
    </div>
  );
}
