import type { Bot, EnvironmentId, ThreadId } from "@n9tools/contracts";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveRestoreIcon, SendIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { requestConfirmDialog } from "../../confirmDialog";
import { useOwnerWindow } from "../../lib/ownerWindow";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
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

interface FirstMessageState {
  readonly draft: string;
  readonly sending: boolean;
  readonly error: string | null;
}

const EMPTY_STATE: FirstMessageState = {
  draft: "",
  sending: false,
  error: null,
};

export function OrcaBotChatPane(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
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
    readonly state: FirstMessageState;
  }>(() => ({ scope: scopeKey, state: EMPTY_STATE }));
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const local = stored.scope === scopeKey ? stored.state : EMPTY_STATE;
  const activeScopeRef = useRef(scopeKey);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores late async send completions after switching bots
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const updateLocal = (patch: Partial<FirstMessageState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

  const handleFirstSend = async () => {
    const text = local.draft.trim();
    if (text.length === 0 || local.sending || !canSend || isDeleted) return;
    const submitScope = scopeKey;
    updateLocal({ sending: true, error: null });
    const result = await sendMessage({
      environmentId: props.environmentId,
      input: { botId: bot.botId, text },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ sending: false, error: failure });
      return;
    }
    updateLocal({ sending: false, draft: "" });
  };

  const handleRestore = async () => {
    if (!canRestore || lifecycleBusy) return;
    setLifecycleBusy(true);
    updateLocal({ error: null });
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) updateLocal({ error: failure });
  };

  const handleHardDelete = async () => {
    if (!canRemove || lifecycleBusy) return;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setLifecycleBusy(true);
    updateLocal({ error: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ error: failure });
      return;
    }
    props.onDeletedHard();
  };

  const standaloneThreadId = bot.standaloneThreadId as ThreadId | null;
  const openFullThread = () => {
    if (standaloneThreadId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId: standaloneThreadId },
    });
  };
  const embeddedPanel: SideChatParentPanel | undefined =
    standaloneThreadId === null
      ? undefined
      : {
          hostRef: scopeThreadRef(props.environmentId, standaloneThreadId),
          openToolDiff: openFullThread,
          runShellCommand: openFullThread,
        };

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
              disabled={!canRestore || lifecycleBusy}
              onClick={() => void handleRestore()}
            >
              <ArchiveRestoreIcon aria-hidden="true" />
              <T>Restore</T>
            </Button>
            <Button
              size="compact"
              variant="destructive-outline"
              disabled={!canRemove || lifecycleBusy}
              onClick={() => void handleHardDelete()}
            >
              <Trash2Icon aria-hidden="true" />
              <T>Delete permanently</T>
            </Button>
          </div>
        </div>
      ) : null}

      {standaloneThreadId !== null ? (
        <div data-side-chat-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
          <BackgroundThreadContext value>
            <ComposerHandleContext value={null}>
              <ChatView
                environmentId={props.environmentId}
                threadId={standaloneThreadId}
                routeKind="server"
                embedded={embeddedPanel}
                reserveTitleBarControlInset={false}
                composerDisabledReason={disabledReason}
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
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
            {local.error === null ? null : (
              <p role="alert" className="text-xs text-destructive">
                {local.error}
              </p>
            )}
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
