// 职责：一个成员实例的隔离记事编辑器：查看服务端托管的条目，人类可增、改、删；bot 自己只能提议。
// 边界：只调用 rooms.listMemberNotes / rooms.addMemberNote / rooms.updateMemberNote / rooms.removeMemberNote。
// 不变量：未加载到服务端真实列表前不展示“暂无记事”也不允许写入；只读客户端不能改；提交前按服务端同样的规范拦截。
import type { AsyncResult } from "effect/reactivity";
import type {
  EnvironmentId,
  RoomInstanceNote,
  RoomMemberInstanceId,
  RoomId,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, T, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { BOT_NOTE_MAX_CHARS, noteAddRejection, type NoteAddRejection } from "./roomContext.logic";

const ALWAYS_ALLOWED = Atom.make(true);

function rejectionMessage(rejection: NoteAddRejection, m: ReturnType<typeof useMessages>): string {
  if (rejection === "empty") return m(msg("A note needs some text."));
  if (rejection === "duplicate") return m(msg("This note is already saved."));
  return m(msg`Notes are limited to ${{ limit: BOT_NOTE_MAX_CHARS }} characters.`);
}

interface NotesState {
  readonly draft: string;
  readonly editing: { readonly noteId: string; readonly text: string } | null;
  readonly busy: boolean;
  readonly error: string | null;
}

const EMPTY_STATE: NotesState = {
  draft: "",
  editing: null,
  busy: false,
  error: null,
};

export function BotNotesEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly instanceId: RoomMemberInstanceId;
  readonly name: string;
  readonly canEdit: boolean;
}) {
  const m = useMessages();
  const notesQuery = roomEnvironment.memberNotes({
    environmentId: props.environmentId,
    input: { roomId: props.roomId, instanceId: props.instanceId },
  });
  const notesResult = useEnvironmentQuery(notesQuery);
  const notes = notesResult.data?.notes ?? [];
  // An empty array is a loaded, empty list; null is a read still in flight or one that failed.
  const loaded = notesResult.data !== null;
  const canAdd = useAtomValue(
    roomEnvironment.addMemberNote.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUpdate = useAtomValue(
    roomEnvironment.updateMemberNote.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    roomEnvironment.removeMemberNote.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canEdit = props.canEdit && canAdd && canUpdate && canRemove;
  const addNote = useAtomCommand(roomEnvironment.addMemberNote, { reportFailure: false });
  const updateNote = useAtomCommand(roomEnvironment.updateMemberNote, {
    reportFailure: false,
  });
  const removeNote = useAtomCommand(roomEnvironment.removeMemberNote, {
    reportFailure: false,
  });
  const scopeKey = `${props.environmentId}:${props.roomId}:${props.instanceId}`;
  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: NotesState;
  }>(() => ({ scope: scopeKey, state: EMPTY_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_STATE;
  const { draft, editing, busy, error } = local;
  const activeScopeRef = useRef(scopeKey);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores async note results after the editor switches member
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const update = (patch: Partial<NotesState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

  const run = async (
    operation: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
  ): Promise<boolean> => {
    const submitScope = scopeKey;
    update({ busy: true, error: null });
    const result = await operation();
    if (activeScopeRef.current !== submitScope) return false;
    const failure = roomCommandFailure(result);
    update({ busy: false, error: failure });
    return failure === null;
  };

  const add = async () => {
    if (!canEdit || busy || !loaded) return;
    const rejection = noteAddRejection(notes, draft);
    if (rejection !== null) {
      update({ error: rejectionMessage(rejection, m) });
      return;
    }
    const text = draft.trim();
    const ok = await run(() =>
      addNote({
        environmentId: props.environmentId,
        input: { roomId: props.roomId, instanceId: props.instanceId, text },
      }),
    );
    if (ok) update({ draft: "" });
  };

  const saveEdit = async () => {
    if (editing === null || busy || !canEdit || !loaded) return;
    const rejection = noteAddRejection(
      notes.filter((note) => note.noteId !== editing.noteId),
      editing.text,
    );
    if (rejection !== null) {
      update({ error: rejectionMessage(rejection, m) });
      return;
    }
    const ok = await run(() =>
      updateNote({
        environmentId: props.environmentId,
        input: {
          roomId: props.roomId,
          instanceId: props.instanceId,
          noteId: editing.noteId,
          text: editing.text.trim(),
        },
      }),
    );
    if (ok) update({ editing: null });
  };

  const remove = async (noteId: string) => {
    if (!canEdit || busy || !loaded) return;
    await run(() =>
      removeNote({
        environmentId: props.environmentId,
        input: { roomId: props.roomId, instanceId: props.instanceId, noteId },
      }),
    );
  };

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="font-medium text-xs">{props.name}</h4>
        {loaded ? (
          <span className="text-xs text-muted-foreground">
            {m(msg`${{ count: notes.length }} notes`)}
          </span>
        ) : null}
      </div>
      {notesResult.error !== null ? (
        <div
          role="alert"
          className="flex flex-col gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
        >
          <p>
            <T>Notes could not be loaded. Editing stays off until they are.</T>
          </p>
          <p className="[overflow-wrap:anywhere]">{notesResult.error}</p>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="w-fit"
            onClick={() => notesResult.refresh()}
          >
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {!loaded ? (
        notesResult.error === null ? (
          <p role="status" className="text-xs text-muted-foreground">
            <T>Loading notes…</T>
          </p>
        ) : null
      ) : notes.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No notes yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {notes.map((note) => (
            <BotNoteRow
              key={note.noteId}
              note={note}
              canEdit={canEdit && loaded}
              busy={busy}
              editing={editing}
              onStartEdit={() => update({ editing: { noteId: note.noteId, text: note.text } })}
              onCancelEdit={() => update({ editing: null })}
              onChangeEdit={(text) =>
                setStored((current) =>
                  current.scope === scopeKey && current.state.editing !== null
                    ? {
                        scope: scopeKey,
                        state: {
                          ...current.state,
                          editing: { ...current.state.editing, text },
                        },
                      }
                    : current,
                )
              }
              onSaveEdit={() => void saveEdit()}
              onRemove={() => void remove(note.noteId)}
            />
          ))}
        </ul>
      )}
      {canEdit ? (
        <div className="flex flex-col gap-1.5">
          <Textarea
            value={draft}
            onChange={(event) => update({ draft: event.target.value })}
            placeholder={m(msg("Add a note this bot should remember."))}
            aria-label={m(msg`New note for ${{ name: props.name }}`)}
            size="sm"
            disabled={!loaded}
          />
          <Button
            size="compact"
            className="self-end"
            disabled={busy || !loaded || draft.trim().length === 0}
            onClick={() => void add()}
          >
            <T>Add note</T>
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Read-only connection: notes cannot be changed here.</T>
        </p>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

function BotNoteRow(props: {
  readonly note: RoomInstanceNote;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly editing: { readonly noteId: string; readonly text: string } | null;
  readonly onStartEdit: () => void;
  readonly onCancelEdit: () => void;
  readonly onChangeEdit: (text: string) => void;
  readonly onSaveEdit: () => void;
  readonly onRemove: () => void;
}) {
  const m = useMessages();
  const isEditing = props.editing?.noteId === props.note.noteId;
  return (
    <li className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5">
      {isEditing ? (
        <div className="flex flex-col gap-1.5">
          <Textarea
            value={props.editing?.text ?? ""}
            onChange={(event) => props.onChangeEdit(event.target.value)}
            aria-label={m(msg("Edit note"))}
            size="sm"
          />
          <div className="flex items-center gap-1.5 self-end">
            <Button size="compact" variant="ghost" onClick={props.onCancelEdit}>
              <T>Cancel</T>
            </Button>
            <Button
              size="compact"
              disabled={props.busy || (props.editing?.text.trim().length ?? 0) === 0}
              onClick={props.onSaveEdit}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="whitespace-pre-wrap break-words text-xs">{props.note.text}</p>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <span>
              {props.note.source === "bot"
                ? m(msg("Proposed by the bot"))
                : props.note.source === "seed"
                  ? m(msg("Seed note"))
                  : m(msg("Added by a person"))}
            </span>
            <RelativeTime timestamp={props.note.createdAt} />
            {props.canEdit ? (
              <span className="ms-auto flex items-center gap-1.5">
                <button
                  type="button"
                  className="cursor-pointer rounded-sm p-0.5 hover:text-foreground"
                  onClick={props.onStartEdit}
                  disabled={props.busy}
                >
                  <T>Edit</T>
                </button>
                <button
                  type="button"
                  className="cursor-pointer rounded-sm p-0.5 hover:text-destructive"
                  onClick={props.onRemove}
                  disabled={props.busy}
                >
                  <T>Delete</T>
                </button>
              </span>
            ) : null}
          </div>
        </>
      )}
    </li>
  );
}
