// 职责：房间置顶记事编辑：列表、作者、条数与字节上限提示，以及人类的增删（即时上屏、失败回滚、删除可撤回）。
// 边界：只调用 rooms.addPin / rooms.removePin；上限由服务端 RoomPinBoard.limits 提供。
// 不变量：未加载成功不把空列表当成“没有置顶”也不允许写入；删除在 4 秒撤回期内零副作用；
//         乐观置顶落库前不提供删除（它的 optimistic:* pinId 服务端不认）；提交失败保留草稿并显示原因。
import type { EnvironmentId, RoomId, RoomPin, RoomPinBoard } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, T, useMessages, Var } from "gt-react";
import { useImperativeHandle, useState, type RefObject } from "react";

import { COYOTE_UNDO_GRACE_MS, useCoyoteUndo } from "../../hooks/useCoyoteUndo";
import { useAtomCommand } from "../../state/use-atom-command";
import { CoyoteUndoBanner } from "../CoyoteUndoBanner";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { roomCommandFailure } from "./roomCommandResult";
import { roomContextEnvironment } from "./roomContextAtoms";
import { roomPinTextRejection, utf8ByteLength } from "./roomContext.logic";

const OPTIMISTIC_PIN_PREFIX = "optimistic:";
const ALWAYS_ALLOWED = Atom.make(true);

type RoomPinCoyoteAction = {
  readonly kind: "removePin";
  readonly roomId: RoomId;
  readonly pinId: string;
};

export function RoomPinsEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  /** The loaded board, or null while the context read is in flight or failed. */
  readonly board: RoomPinBoard | null;
  readonly status: "loading" | "failed" | "ready";
  /** The human member's name, used only by the optimistic row until the server answers. */
  readonly authorName: string;
  readonly canEdit: boolean;
  /**
   * Lets the room drop a pending removal the moment it is archived, before canEdit catches up.
   * Returns a callback that puts it back if the archive fails.
   */
  readonly discardPendingRemoval?:
    | RefObject<((roomId: RoomId) => (() => void) | null) | null>
    | undefined;
}) {
  const m = useMessages();
  const canAddPin = useAtomValue(
    roomContextEnvironment.addPin.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemovePin = useAtomValue(
    roomContextEnvironment.removePin.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canAdd = props.canEdit && canAddPin;
  const canRemove = props.canEdit && canRemovePin;
  const [draft, setDraft] = useState("");
  const [optimisticPins, setOptimisticPins] = useState<ReadonlyArray<RoomPin>>([]);
  const [confirmedPins, setConfirmedPins] = useState<ReadonlyArray<RoomPin>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addPin = useAtomCommand(roomContextEnvironment.addPin, { reportFailure: false });
  const removePin = useAtomCommand(roomContextEnvironment.removePin, { reportFailure: false });
  const removePinNow = async (action: RoomPinCoyoteAction) => {
    setBusy(true);
    setError(null);
    const result = await removePin({
      environmentId: props.environmentId,
      input: { roomId: action.roomId, pinId: action.pinId },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setError(failure);
    else setConfirmedPins((current) => current.filter((pin) => pin.pinId !== action.pinId));
  };
  // Losing edit rights mid-grace (the room was archived) drops the removal instead of sending it.
  const coyote = useCoyoteUndo<RoomPinCoyoteAction>((action) => {
    if (canRemove) void removePinNow(action);
  });
  const armedRemoval = coyote.state.status === "armed" ? coyote.state.action : null;
  const pendingRemoval = canRemove && armedRemoval?.roomId === props.roomId ? armedRemoval : null;
  useImperativeHandle(props.discardPendingRemoval, () => (roomId: RoomId) => {
    if (coyote.state.status !== "armed" || coyote.state.action?.roomId !== roomId) return null;
    const dropped = coyote.undo();
    return dropped === null ? null : () => coyote.restore(dropped);
  });
  const loaded = props.status === "ready" && props.board !== null;
  const limits = props.board?.limits ?? null;
  const deliveredPins = props.board?.pins ?? [];
  const deliveredPinIds = new Set(deliveredPins.map((pin) => pin.pinId));
  const pendingConfirmedPins = confirmedPins.filter((pin) => !deliveredPinIds.has(pin.pinId));
  // A pin the server already returned replaces its optimistic twin by text.
  const deliveredTexts = new Set(
    [...deliveredPins, ...pendingConfirmedPins].map((pin) => pin.text),
  );
  const pins = [
    ...deliveredPins,
    ...pendingConfirmedPins,
    ...optimisticPins.filter((pin) => !deliveredTexts.has(pin.text)),
  ].filter((pin) => pin.pinId !== pendingRemoval?.pinId);
  const full = limits !== null && pins.length >= limits.maxCount;
  const draftBytes = utf8ByteLength(draft.trim());
  const draftRejection =
    limits === null || draft.trim().length === 0
      ? null
      : roomPinTextRejection(draft, limits.maxTextBytes);
  const canSubmit =
    canAdd &&
    loaded &&
    !busy &&
    draft.trim().length > 0 &&
    !full &&
    !pendingRemoval &&
    draftRejection === null;

  const submit = async () => {
    const text = draft.trim();
    if (text.length === 0 || busy || !canAdd || !loaded || full || draftRejection !== null) return;
    const previousPinIds = new Set(deliveredPins.map((candidate) => candidate.pinId));
    const pin: RoomPin = {
      pinId: `${OPTIMISTIC_PIN_PREFIX}${Date.now()}`,
      roomId: props.roomId,
      text,
      author: { kind: "human", name: props.authorName },
      createdAt: new Date().toISOString(),
    };
    setOptimisticPins((current) => [...current, pin]);
    setDraft("");
    setBusy(true);
    setError(null);
    const result = await addPin({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, text },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setOptimisticPins((current) => current.filter((candidate) => candidate.pinId !== pin.pinId));
      setDraft(text);
      setError(failure);
      return;
    }
    const savedPin =
      result._tag === "Success"
        ? result.value.pins.find(
            (candidate) => candidate.text === text && !previousPinIds.has(candidate.pinId),
          )
        : undefined;
    setOptimisticPins((current) => current.filter((candidate) => candidate.pinId !== pin.pinId));
    if (savedPin !== undefined) {
      setConfirmedPins((current) => [
        ...current.filter((candidate) => candidate.pinId !== savedPin.pinId),
        savedPin,
      ]);
    }
  };

  return (
    <section className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Pinned notes</T>
        </h3>
        {!loaded || limits === null ? null : (
          <span className="text-xs text-muted-foreground">
            {m(
              msg`${{ count: pins.length }} of ${{ limit: limits.maxCount }} pins · ${{ bytes: limits.maxBytes }} byte budget`,
            )}
          </span>
        )}
      </div>
      {pendingRemoval === null ? null : (
        <CoyoteUndoBanner graceMs={COYOTE_UNDO_GRACE_MS} onUndo={() => coyote.undo()}>
          <T>A pin will be removed. Undo keeps it.</T>
        </CoyoteUndoBanner>
      )}
      {props.status === "loading" ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Loading pinned notes…</T>
        </p>
      ) : props.status === "failed" ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Pinned notes could not be loaded. Adding stays off until they are.</T>
        </p>
      ) : pins.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No pinned notes yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {pins.map((pin) => (
            <li
              key={pin.pinId}
              className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5"
            >
              <p className="whitespace-pre-wrap break-words text-sm">{pin.text}</p>
              <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                <span>
                  {m(msg`Pinned by ${{ author: pin.author.name }}`)}
                  {pin.author.kind === "bot" ? ` · ${m(msg("Bot"))}` : ""}
                </span>
                <RelativeTime timestamp={pin.createdAt} />
                {canRemove && loaded && !pin.pinId.startsWith(OPTIMISTIC_PIN_PREFIX) ? (
                  <button
                    type="button"
                    className="ms-auto cursor-pointer rounded-sm p-0.5 hover:text-destructive"
                    aria-label={m(msg("Remove pin"))}
                    disabled={busy}
                    onClick={() =>
                      coyote.arm({ kind: "removePin", roomId: props.roomId, pinId: pin.pinId })
                    }
                  >
                    <T>Remove</T>
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {canAdd ? (
        <div className="flex flex-col gap-1.5">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={m(msg("Add a pin every member should see."))}
            aria-label={m(msg("New pinned note"))}
            className="min-h-14"
            disabled={full || !loaded || pendingRemoval !== null}
            aria-invalid={draftRejection === "too_long" || undefined}
          />
          {limits === null ? null : draftRejection === "too_long" ? (
            <p role="alert" className="text-2xs text-destructive">
              <T>
                Pin text is limited to <Var>{limits.maxTextBytes}</Var> bytes (currently{" "}
                <Var>{draftBytes}</Var>).
              </T>
            </p>
          ) : (
            <p className="text-2xs text-muted-foreground">
              <T>
                <Var>{draftBytes}</Var> / <Var>{limits.maxTextBytes}</Var> bytes
              </T>
            </p>
          )}
          <div className="flex items-center justify-between gap-2">
            {full ? (
              <span className="text-xs text-muted-foreground">
                <T>The pin board is full. Remove one first.</T>
              </span>
            ) : (
              <span />
            )}
            <Button size="compact" disabled={!canSubmit} onClick={() => void submit()}>
              <T>Pin</T>
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Read-only connection: pins cannot be changed here.</T>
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
