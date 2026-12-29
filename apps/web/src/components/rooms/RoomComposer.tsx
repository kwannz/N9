// 职责：房间输入框：发送人类发言，并在 @ 后只列出房间里的 bot 成员与 @everyone。
// 边界：只调用 rooms.postMessage；点名解析与投递由服务端负责，客户端不做本地路由。
// 不变量：点发送即乐观上屏并清空输入；RPC 失败时回滚乐观消息、恢复草稿并显示原因；成功时通知回收本地乐观消息；同一时刻至多一个发送请求。
import type { EnvironmentId, RoomId, RoomMember, RoomReplyPolicy } from "@n9tools/contracts";
import {
  clearRoomEmptyMentionNotice,
  initialRoomEmptyMentionNoticeState,
  roomEmptyMentionNoticeVisible,
  roomNoticeContextKey,
  roomPostWokeNobody,
  showRoomEmptyMentionNotice,
  syncRoomEmptyMentionNoticeContext,
} from "@n9tools/client-runtime/state/rooms";
import { T, useGT } from "gt-react";
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import {
  completeMention,
  mentionCandidates,
  mentionTokenAt,
  type RoomMentionCandidate,
} from "./roomTimeline.logic";
import { formatQuotedFileSnippet, type RoomFileQuoteSelection } from "./roomFilePath.logic";
import { useAtomCommand } from "../../state/use-atom-command";

export interface RoomComposerHandle {
  readonly insertMention: (memberName: string) => void;
  readonly insertQuote: (quote: RoomFileQuoteSelection) => void;
}

export function RoomComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly members: ReadonlyArray<RoomMember>;
  readonly routingMode: "router" | "group_engine";
  readonly replyPolicy: RoomReplyPolicy;
  readonly paused: boolean;
  /** 已归档房间拒绝发言；调用方同时把 canPost 置为 false。 */
  readonly archived: boolean;
  readonly legacy?: boolean | undefined;
  /** 只读客户端看得到输入框但不能发送；服务端仍是最终裁决者。 */
  readonly canPost: boolean;
  readonly composerRef?: RefObject<RoomComposerHandle | null> | undefined;
  /** 点击发送时先本地乐观上屏；返回的本地 id 用于失败回滚。 */
  readonly onPostStart: (text: string) => string;
  readonly onPostFailed: (localId: string) => void;
  readonly onPostSettled: (localId: string, utteranceNumber?: number) => void | Promise<void>;
}) {
  const gt = useGT();
  const post = useAtomCommand(roomEnvironment.postMessage, { reportFailure: false });
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [closedToken, setClosedToken] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emptyMentionNotice, setEmptyMentionNotice] = useState(() =>
    initialRoomEmptyMentionNoticeState(""),
  );
  const botMemberCount = props.members.filter((member) => member.kind === "bot").length;
  const noticeContextKey = roomNoticeContextKey({
    roomId: props.roomId,
    routingMode: props.routingMode,
    replyPolicy: props.replyPolicy,
    botMemberCount,
  });
  const currentNoticeState = syncRoomEmptyMentionNoticeContext(
    emptyMentionNotice,
    noticeContextKey,
  );
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- clears the stale notice and advances the context generation when policy changes
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- clears the stale notice and advances the context generation when policy changes
    setEmptyMentionNotice((current) =>
      syncRoomEmptyMentionNoticeContext(current, noticeContextKey),
    );
  }, [noticeContextKey]);

  const token = mentionTokenAt(draft, caret);
  const tokenKey = token === null ? null : `${token.start}:${token.query}`;
  const candidates =
    token !== null && tokenKey !== closedToken ? mentionCandidates(props.members, token.query) : [];
  const active = candidates.length === 0 ? 0 : Math.min(activeIndex, candidates.length - 1);

  const insert = (candidate: RoomMentionCandidate) => {
    if (token === null) return;
    const completed = completeMention(draft, token, candidate.name);
    setDraft(completed.text);
    setCaret(completed.caret);
    setActiveIndex(0);
    setClosedToken(null);
    // Let the controlled value render before restoring the caret after the inserted name.
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (textarea === null) return;
      textarea.focus();
      textarea.setSelectionRange(completed.caret, completed.caret);
    });
  };

  useImperativeHandle(props.composerRef, () => ({
    insertMention: (memberName: string) => {
      const normalized = memberName.normalize("NFC").trim();
      if (normalized.length === 0) return;
      const prefix = draft.length > 0 && !/\s$/u.test(draft) ? " " : "";
      const next = `${draft}${prefix}@${normalized} `;
      setDraft(next);
      setCaret(next.length);
      setActiveIndex(0);
      setClosedToken(null);
      setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (textarea === null) return;
        textarea.focus();
        textarea.setSelectionRange(next.length, next.length);
      });
    },
    insertQuote: (quote: RoomFileQuoteSelection) => {
      const snippet = formatQuotedFileSnippet(quote);
      const separator = draft.trim().length > 0 ? "\n\n" : "";
      const next = `${draft.trimEnd()}${separator}${snippet}\n`;
      setDraft(next);
      setCaret(next.length);
      setActiveIndex(0);
      setClosedToken(null);
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (textarea === null) return;
        textarea.focus();
        textarea.setSelectionRange(next.length, next.length);
      });
    },
  }));

  const send = async () => {
    const text = draft.trim();
    if (text.length === 0 || sending) return;
    const localId = props.onPostStart(text);
    setSending(true);
    setError(null);
    setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
    setDraft("");
    setCaret(0);
    setActiveIndex(0);
    const sentNoticeState = currentNoticeState;
    const result = await post({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, text },
    });
    setSending(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      props.onPostFailed(localId);
      setDraft(text);
      setError(failure);
      return;
    }
    if (result._tag === "Success") {
      const wokeNobody = roomPostWokeNobody({
        routingMode: props.routingMode,
        replyPolicy: props.replyPolicy,
        botMemberCount,
        text,
        recipients: result.value.recipients,
        queued: result.value.queued,
      });
      setEmptyMentionNotice((current) =>
        showRoomEmptyMentionNotice(current, {
          wokeNobody,
          sentContextKey: sentNoticeState.contextKey,
          sentGeneration: sentNoticeState.generation,
        }),
      );
    }
    const utteranceNumber = result._tag === "Success" ? result.value.utteranceNumber : undefined;
    void props.onPostSettled(localId, utteranceNumber);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (candidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % candidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((index) => (index - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insert(candidates[active]!);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setClosedToken(tokenKey);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div className="relative flex shrink-0 flex-col gap-2 border-t border-border/60 p-3">
      {candidates.length > 0 ? (
        <ul
          aria-label={gt`Room members to mention`}
          className="absolute inset-x-3 bottom-full z-20 mb-1 max-h-56 overflow-y-auto rounded-lg border bg-popover p-1 shadow-lg"
        >
          {candidates.map((candidate) => (
            <li key={`${candidate.kind}:${candidate.name}`}>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent data-active:bg-accent"
                data-active={candidate === candidates[active] ? "" : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insert(candidate)}
              >
                <span className="truncate">@{candidate.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {candidate.kind === "everyone" ? <T>all bots</T> : <T>bot</T>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex min-w-0 items-end gap-2">
        <Textarea
          ref={textareaRef}
          className="min-w-0 flex-1"
          rows={2}
          value={draft}
          disabled={!props.canPost}
          aria-label={gt`Message the room`}
          placeholder={gt`Message the room. @ a member to wake it.`}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setCaret(event.currentTarget.selectionStart);
            setActiveIndex(0);
            setClosedToken(null);
            setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
          }}
          onClick={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => setCaret(event.currentTarget.selectionStart)}
        />
        <Button
          size="sm"
          onClick={() => void send()}
          disabled={!props.canPost || sending || draft.trim().length === 0}
        >
          <T>Send</T>
        </Button>
      </div>
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {roomEmptyMentionNoticeVisible(currentNoticeState, noticeContextKey) ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>No member was mentioned. Add @member or @everyone to wake a bot.</T>
        </p>
      ) : null}
      {props.archived ? (
        <p className="text-xs text-muted-foreground">
          <T>This room is archived. Restore it to post again.</T>
        </p>
      ) : props.legacy === true ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>This room is not bound to a project yet. Bind it to a project before continuing.</T>
        </p>
      ) : props.paused ? (
        <p className="text-xs text-muted-foreground">
          <T>This room is stopped. Replying resumes it.</T>
        </p>
      ) : null}
    </div>
  );
}
