import { type Bot, type EnvironmentId, type RoomSummary } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  BotIcon,
  ChevronRightIcon,
  CpuIcon,
  FolderIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldIcon,
  SquareIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotMemoryEditor } from "../rooms/BotMemoryEditor";
import { botEnvironment } from "../rooms/roomAtoms";
import { roomCommandFailure } from "../rooms/roomCommandResult";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { OrcaBotAvatar } from "./OrcaBotAvatar";
import {
  resolveBotEffectiveAvatar,
  resolveBotEffectiveModelLabel,
  resolveBotEffectivePersona,
  resolveBotEffectiveRuntimeMode,
} from "./types";
import { activeRoomBotMembers } from "./useOrcaWorkbenchData";

const ALWAYS_ALLOWED = Atom.make(true);

const INSET_GROUP_CLASS = cn(
  "overflow-hidden rounded-lg bg-foreground/[0.035]",
  "[&>*+*]:relative [&>*+*]:before:pointer-events-none [&>*+*]:before:absolute [&>*+*]:before:top-0",
  "[&>*+*]:before:right-0 [&>*+*]:before:left-3 [&>*+*]:before:border-t [&>*+*]:before:border-border [&>*+*]:before:content-['']",
  "[&>[data-row-icon]+[data-row-icon]]:before:left-[38px]",
);

function SettingsInsetGroup(props: {
  readonly title?: ReactNode;
  readonly action?: ReactNode;
  readonly foot?: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className={cn("flex min-w-0 flex-col gap-1.5", props.className)}>
      {props.title || props.action ? (
        <div className="flex min-h-5 items-center gap-1.5 px-3">
          <h3 className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-xs text-muted-foreground">
            {props.title}
          </h3>
          {props.action}
        </div>
      ) : null}
      <div className={INSET_GROUP_CLASS}>{props.children}</div>
      {props.foot ? (
        <p className="px-3 text-xs leading-4.25 text-muted-foreground">{props.foot}</p>
      ) : null}
    </section>
  );
}

function SettingsInsetRow(props: {
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly value?: string | null;
  readonly end?: ReactNode;
  readonly onOpen?: () => void;
  readonly muted?: boolean;
}) {
  const content = (
    <>
      {props.icon ? (
        <span className="flex w-4 shrink-0 justify-center text-muted-foreground [&_svg]:size-3.5">
          {props.icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate font-medium text-sm leading-4.5",
            props.muted && "text-muted-foreground",
          )}
        >
          {props.title}
        </span>
        {props.detail ? (
          <span className="block truncate text-xs leading-4 text-muted-foreground">
            {props.detail}
          </span>
        ) : null}
      </span>
      {props.value ? (
        <span className="ml-auto max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
          {props.value}
        </span>
      ) : null}
    </>
  );

  if (props.onOpen !== undefined && props.end === undefined) {
    return (
      <button
        type="button"
        data-row-icon={props.icon ? "" : undefined}
        className="flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 py-1.5 pr-2.5 pl-3 text-start outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent/60"
        onClick={props.onOpen}
      >
        {content}
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    );
  }

  return (
    <div
      data-row-icon={props.icon ? "" : undefined}
      className="flex min-h-9 w-full min-w-0 items-center gap-2.5 py-1.5 pr-2.5 pl-3 text-start"
    >
      {content}
      {props.end ? <span className="flex shrink-0 items-center gap-1.5">{props.end}</span> : null}
    </div>
  );
}

export function OrcaBotSettingsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly activeRoomCount: number;
  readonly onBack: () => void;
  readonly onDeletedHard: () => void;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const { bot, onBack } = props;
  const isDeleted = bot.status === "deleted";
  const savedPersona = resolveBotEffectivePersona(bot);

  const canUpdate = useAtomValue(
    botEnvironment.update.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRotate = useAtomValue(
    botEnvironment.rotateSession.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    botEnvironment.remove.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRestore = useAtomValue(
    botEnvironment.restore.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const updateBot = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const rotateSession = useAtomCommand(botEnvironment.rotateSession, { reportFailure: false });
  const removeBot = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const restoreBot = useAtomCommand(botEnvironment.restore, { reportFailure: false });

  const scopeKey = `${props.environmentId}:${bot.botId}`;
  const [draftState, setDraftState] = useState<{
    readonly scope: string;
    readonly name: string;
    readonly persona: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const draftName = draftState?.scope === scopeKey ? draftState.name : bot.name;
  const draftPersona = draftState?.scope === scopeKey ? draftState.persona : savedPersona;
  const nameDirty = draftName.trim() !== bot.name;
  const personaDirty = draftPersona !== savedPersona;
  const dirty = nameDirty || personaDirty;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- handles Escape keyboard return from the in-place bot settings panel
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      onBack();
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [ownerWindow, onBack]);

  const saveChanges = async () => {
    const trimmedName = draftName.trim();
    if (!canUpdate || isDeleted || busy || trimmedName.length === 0 || !dirty) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const nextOverrides = personaDirty
      ? {
          ...bot.overrides,
          persona:
            draftPersona === bot.baseline.persona
              ? ({ mode: "inherit" } as const)
              : ({ mode: "override", value: draftPersona } as const),
        }
      : undefined;
    const result = await updateBot({
      environmentId: props.environmentId,
      input: {
        botId: bot.botId,
        ...(nameDirty ? { name: trimmedName } : {}),
        ...(nextOverrides === undefined ? {} : { overrides: nextOverrides }),
      },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setDraftState(null);
    setNotice(gt`Saved`);
  };

  const handleRotate = async () => {
    if (!canRotate || isDeleted || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await rotateSession({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setNotice(gt`Session rotated`);
  };

  const handleSoftDelete = async () => {
    if (!canRemove || busy) return;
    const confirmMessage =
      props.activeRoomCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: props.activeRoomCount }, { one: part`${{ count: props.activeRoomCount }} active room`, other: part`${{ count: props.activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setError(failure);
  };

  const handleRestore = async () => {
    if (!canRestore || busy) return;
    setBusy(true);
    setError(null);
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setError(failure);
  };

  const handleHardDelete = async () => {
    if (!canRemove || busy) return;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    props.onDeletedHard();
  };

  return (
    <div
      data-testid="orca-bot-settings-panel"
      className="@container/settings-view flex min-h-0 flex-1 flex-col"
    >
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3">
        <Button size="icon-xs" variant="ghost" aria-label={gt`Back`} onClick={props.onBack}>
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        <button
          type="button"
          className="min-w-0 cursor-pointer truncate font-medium text-xs text-muted-foreground hover:text-foreground"
          onClick={props.onBack}
        >
          {bot.name}
        </button>
        <span className="shrink-0 text-xs text-muted-foreground @max-[300px]/settings-view:hidden">
          /
        </span>
        <span className="shrink-0 font-semibold text-xs text-foreground @max-[300px]/settings-view:hidden">
          <T>Settings</T>
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4.5 overflow-y-auto px-3 pt-3.5 pb-6">
        {error === null ? null : (
          <p
            role="alert"
            className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </p>
        )}
        {notice === null ? null : (
          <p
            role="status"
            className="rounded-md bg-success/10 px-3 py-2 text-xs text-success-foreground"
          >
            {notice}
          </p>
        )}

        <div className="flex flex-col gap-2.5 rounded-lg bg-foreground/[0.035] p-3">
          <div className="flex items-center gap-2.5">
            <OrcaBotAvatar
              id={bot.botId}
              name={draftName || bot.name}
              avatar={resolveBotEffectiveAvatar(bot)}
              className="size-8 rounded-lg text-xs"
            />
            <Input
              size="compact"
              value={draftName}
              disabled={!canUpdate || isDeleted || busy}
              aria-label={gt`Bot name`}
              className="min-w-0 flex-1"
              onChange={(event) => {
                setNotice(null);
                setDraftState({
                  scope: scopeKey,
                  name: event.currentTarget.value,
                  persona: draftPersona,
                });
              }}
            />
          </div>
          {dirty ? (
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="compact"
                variant="ghost"
                disabled={busy}
                onClick={() => setDraftState(null)}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="compact"
                disabled={!canUpdate || isDeleted || busy || draftName.trim().length === 0}
                onClick={() => void saveChanges()}
              >
                <T>Save</T>
              </Button>
            </div>
          ) : null}
        </div>

        <SettingsInsetGroup title={<T>Agent</T>}>
          <SettingsInsetRow
            icon={<CpuIcon aria-hidden="true" />}
            title={<T>Model</T>}
            value={resolveBotEffectiveModelLabel(bot)}
          />
          <SettingsInsetRow
            icon={<ShieldIcon aria-hidden="true" />}
            title={<T>Permissions</T>}
            value={resolveBotEffectiveRuntimeMode(bot)}
          />
          <SettingsInsetRow
            icon={<BotIcon aria-hidden="true" />}
            title={<T>Template version</T>}
            value={`v${bot.pinnedVersion}`}
          />
        </SettingsInsetGroup>

        <SettingsInsetGroup title={<T>Soul & persona</T>}>
          <div className="flex flex-col gap-2 p-3">
            <Textarea
              size="sm"
              rows={4}
              value={draftPersona}
              disabled={!canUpdate || isDeleted || busy}
              aria-label={gt`Persona`}
              placeholder={gt`Describe this bot's role, tone, and working rules.`}
              onChange={(event) => {
                setNotice(null);
                setDraftState({
                  scope: scopeKey,
                  name: draftName,
                  persona: event.currentTarget.value,
                });
              }}
            />
            {personaDirty ? (
              <div className="flex justify-end gap-1.5">
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDraftState(null)}
                >
                  <T>Reset</T>
                </Button>
                <Button
                  size="compact"
                  disabled={!canUpdate || isDeleted || busy}
                  onClick={() => void saveChanges()}
                >
                  <T>Save</T>
                </Button>
              </div>
            ) : null}
          </div>
        </SettingsInsetGroup>

        <SettingsInsetGroup title={<T>Memory</T>}>
          <div className="p-3">
            <BotMemoryEditor
              environmentId={props.environmentId}
              botId={bot.botId}
              readOnly={isDeleted}
            />
          </div>
        </SettingsInsetGroup>

        <SettingsInsetGroup title={<T>Session & lifecycle</T>}>
          <SettingsInsetRow
            icon={<RefreshCwIcon aria-hidden="true" />}
            title={<T>Rotate session</T>}
            detail={<T>Start a fresh standalone thread</T>}
            end={
              <Button
                size="compact"
                variant="outline"
                disabled={!canRotate || isDeleted || busy}
                onClick={() => void handleRotate()}
              >
                <T>Rotate</T>
              </Button>
            }
          />
          {isDeleted ? (
            <>
              <SettingsInsetRow
                icon={<ArchiveRestoreIcon aria-hidden="true" />}
                title={<T>Restore bot</T>}
                end={
                  <Button
                    size="compact"
                    disabled={!canRestore || busy}
                    onClick={() => void handleRestore()}
                  >
                    <T>Restore</T>
                  </Button>
                }
              />
              <SettingsInsetRow
                icon={<Trash2Icon aria-hidden="true" />}
                title={<T>Delete permanently</T>}
                end={
                  <Button
                    size="compact"
                    variant="destructive-outline"
                    disabled={!canRemove || busy}
                    onClick={() => void handleHardDelete()}
                  >
                    <T>Delete</T>
                  </Button>
                }
              />
            </>
          ) : (
            <SettingsInsetRow
              icon={<Trash2Icon aria-hidden="true" />}
              title={<T>Delete bot</T>}
              end={
                <Button
                  size="compact"
                  variant="destructive-outline"
                  disabled={!canRemove || busy}
                  onClick={() => void handleSoftDelete()}
                >
                  <T>Delete</T>
                </Button>
              }
            />
          )}
        </SettingsInsetGroup>
      </div>
    </div>
  );
}

export function OrcaGroupSettingsPanel(props: {
  readonly summary: RoomSummary;
  readonly canOperate: boolean;
  readonly canAddMember: boolean;
  readonly canArchive: boolean;
  readonly canDelete: boolean;
  readonly onBack: () => void;
  readonly onAddMember: () => void;
  readonly onOpenMember: (memberId: string, botId: string | null) => void;
  readonly onTogglePause: () => void;
  readonly onToggleArchive: () => void;
  readonly onDeleteRoom: () => void;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const { summary, onBack } = props;
  const members = activeRoomBotMembers(summary.members);
  const archived = summary.room.archivedAt !== null;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- handles Escape keyboard return from the in-place group settings panel
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      onBack();
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [ownerWindow, onBack]);

  return (
    <div
      data-testid="orca-group-settings-panel"
      className="@container/settings-view flex min-h-0 flex-1 flex-col"
    >
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3">
        <Button size="icon-xs" variant="ghost" aria-label={gt`Back`} onClick={props.onBack}>
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        <button
          type="button"
          className="min-w-0 cursor-pointer truncate font-medium text-xs text-muted-foreground hover:text-foreground"
          onClick={props.onBack}
        >
          {summary.room.name}
        </button>
        <span className="shrink-0 text-xs text-muted-foreground @max-[300px]/settings-view:hidden">
          /
        </span>
        <span className="shrink-0 font-semibold text-xs text-foreground @max-[300px]/settings-view:hidden">
          <T>Settings</T>
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4.5 overflow-y-auto px-3 pt-3.5 pb-6">
        <SettingsInsetGroup title={<T>Overview</T>}>
          <SettingsInsetRow
            icon={<UsersIcon aria-hidden="true" />}
            title={<T>Reply policy</T>}
            value={summary.room.replyPolicy === "all" ? gt`All bots reply` : gt`Mentions only`}
          />
          <SettingsInsetRow
            icon={<FolderIcon aria-hidden="true" />}
            title={<T>Handoffs</T>}
            value={`${summary.state.handoffCount} / ${summary.state.handoffLimit}`}
          />
        </SettingsInsetGroup>

        <SettingsInsetGroup
          title={<T>Members</T>}
          action={
            archived ? null : (
              <Button
                size="micro"
                variant="ghost"
                disabled={!props.canAddMember}
                onClick={props.onAddMember}
              >
                <PlusIcon aria-hidden="true" />
                <T>Add</T>
              </Button>
            )
          }
        >
          {members.length === 0 ? (
            <SettingsInsetRow title={<T>No bot members yet</T>} muted />
          ) : (
            members.map((member) => (
              <SettingsInsetRow
                key={member.memberId}
                icon={
                  <OrcaBotAvatar
                    id={member.sourceBotId ?? member.botId ?? member.memberId}
                    name={member.name}
                    className="size-4 rounded-full text-4xs"
                  />
                }
                title={member.name}
                value={member.health ?? gt`Idle`}
                onOpen={() =>
                  props.onOpenMember(member.memberId, member.sourceBotId ?? member.botId)
                }
              />
            ))
          )}
        </SettingsInsetGroup>

        <SettingsInsetGroup title={<T>Controls</T>}>
          {archived ? null : (
            <SettingsInsetRow
              icon={
                summary.state.paused ? (
                  <PlayIcon aria-hidden="true" />
                ) : (
                  <SquareIcon aria-hidden="true" />
                )
              }
              title={summary.state.paused ? <T>Resume group</T> : <T>Stop group</T>}
              end={
                <Button
                  size="compact"
                  variant="outline"
                  disabled={!props.canOperate}
                  onClick={props.onTogglePause}
                >
                  {summary.state.paused ? <T>Resume</T> : <T>Stop</T>}
                </Button>
              }
            />
          )}
          <SettingsInsetRow
            icon={
              archived ? (
                <ArchiveRestoreIcon aria-hidden="true" />
              ) : (
                <ArchiveIcon aria-hidden="true" />
              )
            }
            title={archived ? <T>Restore group</T> : <T>Archive group</T>}
            end={
              <Button
                size="compact"
                variant="outline"
                disabled={!props.canArchive}
                onClick={props.onToggleArchive}
              >
                {archived ? <T>Restore</T> : <T>Archive</T>}
              </Button>
            }
          />
          <SettingsInsetRow
            icon={<Trash2Icon aria-hidden="true" />}
            title={<T>Delete group</T>}
            end={
              <Button
                size="compact"
                variant="destructive-outline"
                disabled={!props.canDelete}
                onClick={props.onDeleteRoom}
              >
                <T>Delete</T>
              </Button>
            }
          />
        </SettingsInsetGroup>
      </div>
    </div>
  );
}
