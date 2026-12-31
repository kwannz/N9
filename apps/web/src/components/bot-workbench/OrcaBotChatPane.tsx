import type { Bot, EnvironmentId, ThreadId } from "@n9tools/contracts";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveRestoreIcon, SendIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { requestConfirmDialog } from "../../confirmDialog";
import { useOwnerWindow } from "../../lib/ownerWindow";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import ChatView from "../ChatView";
import { botEnvironment } from "../rooms/roomAtoms";
import { roomCommandFailure } from "../rooms/roomCommandResult";
import { botDescription } from "../sidebar/sidebarBotCards.logic";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { OrcaBotAvatar } from "./OrcaBotAvatar";
import { resolveBotEffectiveAvatar, resolveBotEffectivePersona } from "./types";

const ALWAYS_ALLOWED = Atom.make(true);

interface BotChatLocalState {
  readonly draft: string;
  readonly sending: boolean;
  readonly lifecycleBusy: boolean;
  readonly error: string | null;
  /** Thread ID returned by bots.sendMessage before bots.get finishes refreshing. */
  readonly pendingThreadId: ThreadId | null;
}

const EMPTY_STATE: BotChatLocalState = {
  draft: "",
  sending: false,
  lifecycleBusy: false,
  error: null,
  pendingThreadId: null,
};

export function OrcaBotChatPane(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly parentPanel?: SideChatParentPanel | undefined;
  readonly onDeletedHard: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const { bot } = props;
  const isDeleted = bot.status === "deleted";

  const sendMessage = useAtomCommand(botEnvironment.sendMessage, { reportFailure: false });
  const restoreBot = useAtomCommand(botEnvironment.restore, { reportFailure: false });
  const removeBot = useAtomCommand(botEnvironment.remove, { reportFailure: false });

  const canSend = useAtomValue(
    botEnvironment.sendMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRestore = useAtomValue(
    botEnvironment.restore.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    botEnvironment.remove.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const scopeKey = `${props.environmentId}\u0000${bot.botId}`;
  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: BotChatLocalState;
  }>(() => ({ scope: scopeKey, state: EMPTY_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_STATE;
  const activeScopeRef = useRef(scopeKey);
  const inFlightSendScopeRef = useRef<string | null>(null);
  const inFlightLifecycleScopeRef = useRef<string | null>(null);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks current bot scope so late async completions from another bot are ignored
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const updateLocal = (patch: Partial<BotChatLocalState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

  const activeThreadId = (bot.standaloneThreadId ?? local.pendingThreadId) as ThreadId | null;
  const threadState = useEnvironmentThread(props.environmentId, activeThreadId);
  const threadHydrated = Option.isSome(threadState.data);
  const threadLoadError = Option.getOrNull(threadState.error);

  const handleFirstSend = async () => {
    const text = local.draft.trim();
    if (
      text.length === 0 ||
      local.sending ||
      inFlightSendScopeRef.current === scopeKey ||
      !canSend ||
      isDeleted
    ) {
      return;
    }
    const submitScope = scopeKey;
    inFlightSendScopeRef.current = submitScope;
    updateLocal({ sending: true, error: null });
    const result = await sendMessage({
      environmentId: props.environmentId,
      input: { botId: bot.botId, text },
    });
    if (inFlightSendScopeRef.current === submitScope) {
      inFlightSendScopeRef.current = null;
    }
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ sending: false, error: failure });
      return;
    }
    const createdThreadId = result._tag === "Success" ? result.value.threadId : null;
    updateLocal({
      sending: false,
      draft: "",
      pendingThreadId: createdThreadId,
    });
  };

  const handleRestore = async () => {
    if (!canRestore || local.lifecycleBusy || inFlightLifecycleScopeRef.current === scopeKey) {
      return;
    }
    const submitScope = scopeKey;
    inFlightLifecycleScopeRef.current = submitScope;
    updateLocal({ lifecycleBusy: true, error: null });
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    if (inFlightLifecycleScopeRef.current === submitScope) {
      inFlightLifecycleScopeRef.current = null;
    }
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    updateLocal({ lifecycleBusy: false, error: failure });
  };

  const handleHardDelete = async () => {
    if (!canRemove || local.lifecycleBusy || inFlightLifecycleScopeRef.current === scopeKey) {
      return;
    }
    const submitScope = scopeKey;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed || activeScopeRef.current !== submitScope) return;
    inFlightLifecycleScopeRef.current = submitScope;
    updateLocal({ lifecycleBusy: true, error: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    if (inFlightLifecycleScopeRef.current === submitScope) {
      inFlightLifecycleScopeRef.current = null;
    }
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ lifecycleBusy: false, error: failure });
      return;
    }
    updateLocal({ lifecycleBusy: false, error: null });
    props.onDeletedHard();
  };

  const openFullThread = () => {
    if (activeThreadId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId: activeThreadId },
    });
  };
  const embeddedPanel: SideChatParentPanel | undefined =
    props.parentPanel ??
    (activeThreadId === null
      ? undefined
      : {
          hostRef: scopeThreadRef(props.environmentId, activeThreadId),
          openToolDiff: openFullThread,
          runShellCommand: openFullThread,
        });

  const disabledReason = isDeleted
    ? gt`This Bot has been deleted. Restore it to send new messages.`
    : null;

  const personaSummary = botDescription(resolveBotEffectivePersona(bot));

  return (
    <div data-testid="orca-bot-chat-pane" className="flex min-h-0 min-w-0 flex-1 flex-col">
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
              size="compact"
              disabled={!canRestore || local.lifecycleBusy}
              onClick={() => void handleRestore()}
            >
              <ArchiveRestoreIcon aria-hidden="true" />
              <T>Restore</T>
            </Button>
            <Button
              size="compact"
              variant="destructive-outline"
              disabled={!canRemove || local.lifecycleBusy}
              onClick={() => void handleHardDelete()}
            >
              <Trash2Icon aria-hidden="true" />
              <T>Delete permanently</T>
            </Button>
          </div>
        </div>
      ) : null}

      {local.error === null ? null : (
        <div
          role="alert"
          data-testid="bot-chat-error-banner"
          className="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-xs text-destructive"
        >
          {local.error}
        </div>
      )}

      {activeThreadId !== null ? (
        threadHydrated ? (
          <div data-side-chat-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
            <BackgroundThreadContext value>
              <ComposerHandleContext value={null}>
                <ChatView
                  key={`${props.environmentId}:${activeThreadId}`}
                  environmentId={props.environmentId}
                  threadId={activeThreadId}
                  routeKind="server"
                  embedded={embeddedPanel}
                  reserveTitleBarControlInset={false}
                  composerDisabledReason={disabledReason}
                />
              </ComposerHandleContext>
            </BackgroundThreadContext>
          </div>
        ) : (
          <div
            data-testid="bot-chat-hydrating"
            className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center"
          >
            {threadLoadError !== null ? (
              <p role="alert" className="max-w-sm text-destructive text-sm">
                {String(threadLoadError)}
              </p>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Loading conversation…</T>
              </p>
            )}
          </div>
        )
      ) : (
        <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col justify-between overflow-y-auto px-4 py-6">
          <div className="mx-auto my-auto flex w-full max-w-[var(--chat-content-max-width)] flex-col items-center gap-3 text-center">
            <OrcaBotAvatar
              id={bot.botId}
              name={bot.name}
              avatar={resolveBotEffectiveAvatar(bot)}
              className="size-12 rounded-xl text-base"
            />
            <h2 className="font-semibold text-lg text-foreground">{bot.name}</h2>
            {personaSummary.length > 0 ? (
              <p className="max-w-md text-sm text-muted-foreground">{personaSummary}</p>
            ) : (
              <p className="max-w-md text-sm text-muted-foreground">
                <T>Send a message to start a standalone conversation with this Bot.</T>
              </p>
            )}
          </div>

          <div className="mx-auto flex w-full max-w-[var(--chat-content-max-width)] flex-col gap-2 pt-4">
            <div className="flex min-w-0 items-end gap-2">
              <Textarea
                className="min-w-0 flex-1"
                rows={2}
                value={local.draft}
                disabled={local.sending || isDeleted || !canSend}
                aria-label={gt`Message ${{ name: bot.name }}`}
                placeholder={
                  isDeleted
                    ? gt`Restore this Bot to send a message.`
                    : gt`Message ${{ name: bot.name }}…`
                }
                onChange={(event) => updateLocal({ draft: event.currentTarget.value })}
                onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleFirstSend();
                  }
                }}
              />
              <Button
                size="sm"
                disabled={!canSend || isDeleted || local.sending || local.draft.trim().length === 0}
                onClick={() => void handleFirstSend()}
              >
                <SendIcon aria-hidden="true" />
                <T>Send</T>
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
