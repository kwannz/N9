// 职责：Bot 级共享记忆记事编辑器：查看、添加、编辑、删除 bot_memory_notes，并展示 16KiB 预算与时间。
// 边界：只调用 bots.listNotes / bots.addNote / bots.updateNote / bots.removeNote；不修改模板或房间。
// 不变量：未加载到服务端真实列表前不展示空态也不允许写入；只读连接或已删 Bot 不能改。
import { BOT_MEMORY_MAX_BYTES, type BotNote, type EnvironmentId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, T, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { botEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const ALWAYS_ALLOWED = Atom.make(true);
const UTF8 = new TextEncoder();

interface NotesState {
  readonly draft: string;
  readonly editingId: string | null;
  readonly editingDraft: string;
  readonly busy: boolean;
  readonly error: string | null;
}

const EMPTY_STATE: NotesState = {
  draft: "",
  editingId: null,
  editingDraft: "",
  busy: false,
  error: null,
};

function noteSourceLabel(source: BotNote["source"], m: ReturnType<typeof useMessages>): string {
  return source === "bot"
    ? m(msg("Proposed by the bot"))
    : source === "seed"
      ? m(msg("Seed note"))
      : m(msg("Added by a person"));
}

function formatByteBudget(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function BotMemoryEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly readOnly?: boolean | undefined;
}) {
  const m = useMessages();
  const notesQuery = useEnvironmentQuery(
    botEnvironment.listNotes({
      environmentId: props.environmentId,
      input: { botId: props.botId },
    }),
  );
  const notes = notesQuery.data?.notes ?? [];
  // An empty array is a loaded, empty list; null is a read still in flight or one that failed.
  const loaded = notesQuery.data !== null;
  const canAdd = useAtomValue(
    botEnvironment.addNote.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUpdate = useAtomValue(
    botEnvironment.updateNote?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    botEnvironment.removeNote.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canEdit = props.readOnly !== true && canAdd && canRemove;
  const canEditExisting = canEdit && canUpdate;
  const addNote = useAtomCommand(botEnvironment.addNote, { reportFailure: false });
  const updateNote = useAtomCommand(botEnvironment.updateNote, { reportFailure: false });
  const removeNote = useAtomCommand(botEnvironment.removeNote, { reportFailure: false });
  const scopeKey = `${props.environmentId}:${props.botId}`;
  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: NotesState;
  }>(() => ({ scope: scopeKey, state: EMPTY_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_STATE;
  const activeScopeRef = useRef(scopeKey);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores late async results after the window switches Bot
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const update = (patch: Partial<NotesState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

  const usedBytes = notes.reduce((sum, note) => sum + UTF8.encode(note.text).length, 0);
  const budgetRatio = Math.min(100, Math.round((usedBytes / BOT_MEMORY_MAX_BYTES) * 100));

  const add = async () => {
    const text = local.draft.trim();
    if (!loaded || !canEdit || local.busy || text.length === 0) return;
    const submitScope = scopeKey;
    update({ busy: true, error: null });
    const result = await addNote({
      environmentId: props.environmentId,
      input: { botId: props.botId, text },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    update({ busy: false, error: failure, ...(failure === null ? { draft: "" } : {}) });
  };

  const saveEdit = async (noteId: string) => {
    const text = local.editingDraft.trim();
    if (!canEditExisting || local.busy || text.length === 0) return;
    const submitScope = scopeKey;
    update({ busy: true, error: null });
    const result = await updateNote({
      environmentId: props.environmentId,
      input: { botId: props.botId, noteId, text },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    update({
      busy: false,
      error: failure,
      ...(failure === null ? { editingId: null, editingDraft: "" } : {}),
    });
  };

  const remove = async (noteId: string) => {
    if (!canEdit || local.busy) return;
    const submitScope = scopeKey;
    update({ busy: true, error: null });
    const result = await removeNote({
      environmentId: props.environmentId,
      input: { botId: props.botId, noteId },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    update({
      busy: false,
      error: failure,
      ...(failure === null && local.editingId === noteId
        ? { editingId: null, editingDraft: "" }
        : {}),
    });
  };

  if (notesQuery.error !== null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="alert" className="max-w-sm text-destructive text-sm">
          {notesQuery.error}
        </p>
        <Button size="compact" variant="outline" onClick={() => notesQuery.refresh()}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  if (!loaded) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="status" className="max-w-sm text-muted-foreground text-sm">
          <T>Loading Bot…</T>
        </p>
      </div>
    );
  }

  return (
    <section className="flex flex-col gap-2" aria-label={m(msg("Bot notes"))}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Bot notes</T>
        </h3>
        <span className="text-muted-foreground text-xs tabular-nums">
          {m(msg`${{ count: notes.length }} notes`)}
        </span>
      </div>
      <p className="text-muted-foreground text-xs">
        <T>Shared with this Bot in every room.</T>
      </p>
      <div className="flex flex-col gap-1" data-testid="bot-memory-budget">
        <div className="flex items-center justify-between text-3xs text-muted-foreground tabular-nums">
          <span>
            <T>Memory budget</T>
          </span>
          <span>{`${formatByteBudget(usedBytes)} / ${formatByteBudget(BOT_MEMORY_MAX_BYTES)} (${budgetRatio}%)`}</span>
        </div>
        <div
          role="progressbar"
          aria-label={m(msg("Memory budget"))}
          aria-valuenow={usedBytes}
          aria-valuemin={0}
          aria-valuemax={BOT_MEMORY_MAX_BYTES}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn(
              "h-full rounded-full transition-all",
              budgetRatio >= 90
                ? "bg-destructive"
                : budgetRatio >= 75
                  ? "bg-warning"
                  : "bg-primary",
            )}
            style={{ width: `${budgetRatio}%` }}
          />
        </div>
      </div>
      {notes.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          <T>No notes yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {notes.map((note) => {
            const isEditing = local.editingId === note.noteId;
            return (
              <li
                key={note.noteId}
                className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5"
              >
                {isEditing ? (
                  <div className="flex flex-col gap-1.5">
                    <Textarea
                      value={local.editingDraft}
                      onChange={(event) => update({ editingDraft: event.currentTarget.value })}
                      aria-label={m(msg("Edit Bot note"))}
                      size="sm"
                      disabled={local.busy}
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        size="compact"
                        variant="ghost"
                        disabled={local.busy}
                        onClick={() => update({ editingId: null, editingDraft: "" })}
                      >
                        <T>Cancel</T>
                      </Button>
                      <Button
                        type="button"
                        size="compact"
                        disabled={local.busy || local.editingDraft.trim().length === 0}
                        onClick={() => void saveEdit(note.noteId)}
                      >
                        <T>Save</T>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="whitespace-pre-wrap break-words text-xs">{note.text}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
                      <span>{noteSourceLabel(note.source, m)}</span>
                      <span aria-hidden="true">·</span>
                      <RelativeTime timestamp={note.createdAt} />
                      <div className="ms-auto flex items-center gap-2">
                        {canEditExisting ? (
                          <button
                            type="button"
                            className="cursor-pointer rounded-sm p-0.5 hover:text-foreground"
                            disabled={local.busy}
                            onClick={() =>
                              update({
                                editingId: note.noteId,
                                editingDraft: note.text,
                                error: null,
                              })
                            }
                          >
                            <T>Edit</T>
                          </button>
                        ) : null}
                        {canEdit ? (
                          <button
                            type="button"
                            className="cursor-pointer rounded-sm p-0.5 hover:text-destructive"
                            disabled={local.busy}
                            onClick={() => void remove(note.noteId)}
                          >
                            <T>Delete</T>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canEdit ? (
        <div className="flex flex-col gap-1.5">
          <Textarea
            value={local.draft}
            onChange={(event) => update({ draft: event.target.value })}
            placeholder={m(msg("Add a note this bot should remember."))}
            aria-label={m(msg("New Bot note"))}
            size="sm"
            disabled={local.busy}
          />
          <Button
            size="compact"
            className="self-end"
            disabled={local.busy || local.draft.trim().length === 0}
            onClick={() => void add()}
          >
            <T>Add note</T>
          </Button>
        </div>
      ) : props.readOnly === true ? null : (
        <p className="text-muted-foreground text-xs">
          <T>Read-only connection: notes cannot be changed here.</T>
        </p>
      )}
      {local.error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {local.error}
        </p>
      )}
    </section>
  );
}
