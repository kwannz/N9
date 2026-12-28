// 职责：房间上下文面板里单个 bot 成员的心跳设置：开关、时段预设、仅工作日、关注点，以及下次心跳时间。
// 边界：只调用 rooms.updateMemberHeartbeat；时段计算与是否送达都由服务端决定，这里只显示 nextHeartbeatAt。
// 不变量：开关立即保存（连同未保存的草稿）；其余字段先成草稿，保存才生效；只读连接或已归档房间不可改。
import {
  ROOM_HEARTBEAT_FOCUS_MAX_LENGTH,
  type EnvironmentId,
  type RoomHeartbeatPreset,
  type RoomId,
  type RoomMember,
  type RoomMemberHeartbeat,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const DEFAULT_HEARTBEAT: RoomMemberHeartbeat = {
  enabled: false,
  preset: "every-4h",
  weekdaysOnly: true,
};

const PRESETS: ReadonlyArray<RoomHeartbeatPreset> = [
  "every-4h",
  "every-2h",
  "twice-daily",
  "mornings",
];

export function RoomHeartbeatEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly member: RoomMember;
  readonly canEdit: boolean;
  /** For a caller whose member does not come from the room's own atoms. */
  readonly onSaved?: () => void;
}) {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const update = useAtomCommand(roomEnvironment.updateMemberHeartbeat, { reportFailure: false });
  const permitted = useAtomValue(
    roomEnvironment.updateMemberHeartbeat.permissionAtom(props.environmentId),
  );
  const canEdit = props.canEdit && permitted;
  const [draft, setDraft] = useState<RoomMemberHeartbeat | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saved = props.member.heartbeat ?? DEFAULT_HEARTBEAT;
  const value = draft ?? saved;
  const dirty =
    draft !== null &&
    (draft.preset !== saved.preset ||
      draft.weekdaysOnly !== saved.weekdaysOnly ||
      (draft.focus ?? "") !== (saved.focus ?? ""));
  const presetLabel = (preset: RoomHeartbeatPreset) =>
    preset === "every-4h"
      ? m(msg("Every 4 hours"))
      : preset === "every-2h"
        ? m(msg("Every 2 hours"))
        : preset === "twice-daily"
          ? m(msg("Twice a day"))
          : m(msg("Every morning"));

  const save = async (next: RoomMemberHeartbeat) => {
    if (!canEdit || busy) return;
    setBusy(true);
    setError(null);
    const focus = next.focus?.trim() ?? "";
    const result = await update({
      environmentId: props.environmentId,
      input: {
        roomId: props.roomId,
        memberId: props.member.memberId,
        heartbeat: {
          enabled: next.enabled,
          preset: next.preset,
          weekdaysOnly: next.weekdaysOnly,
          ...(focus === "" ? {} : { focus }),
        },
      },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setDraft(null);
    props.onSaved?.();
  };

  const edit = (patch: Partial<RoomMemberHeartbeat>) => {
    setDraft({ ...value, ...patch });
    setError(null);
  };

  const next =
    saved.enabled && props.member.nextHeartbeatAt !== undefined
      ? formatUpcomingTimestamp(props.member.nextHeartbeatAt, timestampFormat)
      : null;

  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="font-medium text-3xs text-muted-foreground uppercase tracking-wide">
          <T>Heartbeat</T>
        </p>
        <Switch
          size="sm"
          checked={saved.enabled}
          disabled={!canEdit || busy}
          aria-label={`${props.member.name}: ${m(msg("Heartbeat"))}`}
          onCheckedChange={(enabled) => void save({ ...value, enabled })}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {saved.enabled ? (
          next === null ? (
            <T>Checks in on the room during the day, on the server's clock.</T>
          ) : (
            m(msg`Next heartbeat ${{ time: next }}`)
          )
        ) : (
          <T>Off. Turn it on to have this bot check in on the room during the day.</T>
        )}
      </p>
      {saved.enabled ? (
        <>
          <div className="flex items-center gap-2">
            <Select
              value={value.preset}
              disabled={!canEdit || busy}
              onValueChange={(preset) => {
                if (preset !== null) edit({ preset });
              }}
            >
              <SelectTrigger size="sm" aria-label={m(msg("Heartbeat schedule"))}>
                <SelectValue>{presetLabel(value.preset)}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {PRESETS.map((preset) => (
                  <SelectItem key={preset} value={preset}>
                    {presetLabel(preset)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <T>Weekdays only</T>
              <Switch
                size="sm"
                checked={value.weekdaysOnly}
                disabled={!canEdit || busy}
                onCheckedChange={(weekdaysOnly) => edit({ weekdaysOnly })}
              />
            </label>
          </div>
          <Textarea
            value={value.focus ?? ""}
            onChange={(event) => edit({ focus: event.target.value })}
            aria-label={`${props.member.name}: ${m(msg("Heartbeat focus"))}`}
            placeholder={m(msg("What to look at first (optional)"))}
            maxLength={ROOM_HEARTBEAT_FOCUS_MAX_LENGTH}
            size="sm"
            rows={2}
            disabled={!canEdit || busy}
          />
          {canEdit && dirty ? (
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="compact"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setDraft(null);
                  setError(null);
                }}
              >
                <T>Cancel</T>
              </Button>
              <Button size="compact" disabled={busy} onClick={() => void save(value)}>
                <T>Save</T>
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
