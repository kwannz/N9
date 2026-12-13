// 职责：房间置顶记事编辑：列表、作者、条数与字节上限提示，以及人类的增删。
// 边界：只调用 rooms.addPin / rooms.removePin；上限由服务端 RoomPinBoard.limits 提供。
// 不变量：只读客户端看得到列表但不能增删；提交失败显示一行原因；成功后清空草稿。
import type { EnvironmentId, RoomId, RoomPinBoard } from "@t4tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { roomCommandFailure } from "./roomCommandResult";
import { roomContextEnvironment } from "./roomContextAtoms";

export function RoomPinsEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly board: RoomPinBoard | null;
  readonly canEdit: boolean;
}) {
  const m = useMessages();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addPin = useAtomCommand(roomContextEnvironment.addPin, { reportFailure: false });
  const removePin = useAtomCommand(roomContextEnvironment.removePin, { reportFailure: false });

  const pins = props.board?.pins ?? [];
  const limits = props.board?.limits ?? null;
  const full = limits !== null && pins.length >= limits.maxCount;
  const canSubmit = props.canEdit && !busy && draft.trim().length > 0 && !full;

  const submit = async () => {
    const text = draft.trim();
    if (text.length === 0 || busy || !props.canEdit) return;
    setBusy(true);
    setError(null);
    const result = await addPin({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, text },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setDraft("");
  };

  const remove = async (pinId: string) => {
    if (busy || !props.canEdit) return;
    setBusy(true);
    setError(null);
    const result = await removePin({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, pinId },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setError(failure);
  };

  return (
    <section className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Pinned notes</T>
        </h3>
        {limits === null ? null : (
          <span className="text-xs text-muted-foreground">
            {m(
              msg`${{ count: pins.length }} of ${{ limit: limits.maxCount }} pins · ${{ bytes: limits.maxBytes }} byte budget`,
            )}
          </span>
        )}
      </div>
      {pins.length === 0 ? (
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
                {props.canEdit ? (
                  <button
                    type="button"
                    className="ms-auto cursor-pointer rounded-sm p-0.5 hover:text-destructive"
                    aria-label={m(msg("Remove pin"))}
                    disabled={busy}
                    onClick={() => void remove(pin.pinId)}
                  >
                    <T>Remove</T>
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {props.canEdit ? (
        <div className="flex flex-col gap-1.5">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={m(msg("Add a pin every member should see."))}
            aria-label={m(msg("New pinned note"))}
            className="min-h-14"
            maxLength={limits?.maxTextBytes ?? 400}
            disabled={full}
          />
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
