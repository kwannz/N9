import {
  roomProjectBinding,
  type Bot,
  type EnvironmentId,
  type RoomMemberHealth,
  type RoomSummary,
} from "@n9tools/contracts";
import { roomInstanceMembers } from "@n9tools/client-runtime/state/rooms";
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
  PlusIcon,
  RefreshCwIcon,
  ShieldIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotMemoryEditor } from "../rooms/BotMemoryEditor";
import { MemberInstanceEditor } from "../rooms/MemberInstanceEditor";
import { RoomFoldersSection } from "../rooms/RoomFoldersSection";
import { RoomHeartbeatEditor } from "../rooms/RoomHeartbeatEditor";
import { RoomOrchestrationSection } from "../rooms/RoomOrchestrationSection";
import { RoomPinsEditor } from "../rooms/RoomPinsEditor";
import { RoomScheduledTasksSection } from "../rooms/RoomScheduledTasksSection";
import { botEnvironment, botTemplateEnvironment } from "../rooms/roomAtoms";
import { roomCommandFailure } from "../rooms/roomCommandResult";
import { roomContextEnvironment } from "../rooms/roomContextAtoms";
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

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
  );
}

function memberHealthLabel(
  health: RoomMemberHealth | undefined,
  gt: ReturnType<typeof useGT>,
): string {
  switch (health) {
    case "working":
      return gt`Working`;
    case "waiting":
      return gt`Needs you`;
    case "stalled":
      return gt`Stalled`;
    case "crashed":
      return gt`Crashed`;
    case "idle":
    case undefined:
      return gt`Idle`;
  }
}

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
  readonly highlighted?: boolean;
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
        data-highlighted={props.highlighted === true ? "" : undefined}
        className={cn(
          "flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 py-1.5 pr-2.5 pl-3 text-start outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent/60",
          props.highlighted === true && "bg-accent/70",
        )}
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

interface BotSettingsScopeState {
  readonly nameDraft: string | null;
  readonly personaDraft: string | null;
  /** Optimistically committed values held until bots.get returns matching server data. */
  readonly committedName: string | null;
  readonly committedPersona: string | null;
  readonly busy: boolean;
  readonly notice: string | null;
  readonly error: string | null;
}

const EMPTY_SETTINGS_STATE: BotSettingsScopeState = {
  nameDraft: null,
  personaDraft: null,
  committedName: null,
  committedPersona: null,
  busy: false,
  notice: null,
  error: null,
};

export function OrcaBotSettingsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly activeRoomCount: number;
  readonly onBack: () => void;
  readonly onSoftDeleted?: () => void;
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
  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: BotSettingsScopeState;
  }>(() => ({ scope: scopeKey, state: EMPTY_SETTINGS_STATE }));
  const local = stored.scope === scopeKey ? stored.state : EMPTY_SETTINGS_STATE;
  const activeScopeRef = useRef(scopeKey);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks current bot scope so async mutations ignore stale responses after switching bots
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  const updateLocal = (patch: Partial<BotSettingsScopeState>) => {
    setStored((current) => {
      const base = current.scope === scopeKey ? current.state : EMPTY_SETTINGS_STATE;
      return { scope: scopeKey, state: { ...base, ...patch } };
    });
  };

  const effectiveServerName =
    local.committedName !== null && local.committedName !== bot.name
      ? local.committedName
      : bot.name;
  const effectiveServerPersona =
    local.committedPersona !== null && local.committedPersona !== savedPersona
      ? local.committedPersona
      : savedPersona;

  const draftName = local.nameDraft ?? effectiveServerName;
  const draftPersona = local.personaDraft ?? effectiveServerPersona;
  const nameValid = draftName.trim().length > 0;
  const nameDirty = local.nameDraft !== null && draftName.trim() !== effectiveServerName;
  const personaDirty = local.personaDraft !== null && draftPersona !== effectiveServerPersona;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- handles Escape keyboard return from the in-place bot settings panel
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      onBack();
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [ownerWindow, onBack]);

  const saveChanges = async (section: "name" | "persona") => {
    const saveName = section === "name" ? nameDirty : nameDirty && nameValid;
    const savePersona = section === "persona" ? personaDirty : personaDirty;
    if (!canUpdate || isDeleted || local.busy) return;
    if (saveName && !nameValid) return;
    if (!saveName && !savePersona) return;

    const trimmedName = draftName.trim();
    const submitScope = scopeKey;
    updateLocal({ busy: true, error: null, notice: null });
    const nextOverrides = savePersona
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
        ...(saveName ? { name: trimmedName } : {}),
        ...(nextOverrides === undefined ? {} : { overrides: nextOverrides }),
      },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ busy: false, error: failure });
      return;
    }
    updateLocal({
      busy: false,
      notice: gt`Saved`,
      error: null,
      ...(saveName ? { nameDraft: null, committedName: trimmedName } : {}),
      ...(savePersona ? { personaDraft: null, committedPersona: draftPersona } : {}),
    });
  };

  const handleRotate = async () => {
    if (!canRotate || isDeleted || local.busy) return;
    const submitScope = scopeKey;
    updateLocal({ busy: true, error: null, notice: null });
    const result = await rotateSession({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ busy: false, error: failure });
      return;
    }
    updateLocal({ busy: false, notice: gt`Session rotated`, error: null });
  };

  const handleSoftDelete = async () => {
    if (!canRemove || local.busy) return;
    const submitScope = scopeKey;
    const confirmMessage =
      props.activeRoomCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: props.activeRoomCount }, { one: part`${{ count: props.activeRoomCount }} active room`, other: part`${{ count: props.activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed || activeScopeRef.current !== submitScope) return;
    updateLocal({ busy: true, error: null, notice: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ busy: false, error: failure });
      return;
    }
    updateLocal({ busy: false, error: null });
    props.onSoftDeleted?.();
  };

  const handleRestore = async () => {
    if (!canRestore || local.busy) return;
    const submitScope = scopeKey;
    updateLocal({ busy: true, error: null, notice: null });
    const result = await restoreBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    updateLocal({ busy: false, error: failure });
  };

  const handleHardDelete = async () => {
    if (!canRemove || local.busy) return;
    const submitScope = scopeKey;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed || activeScopeRef.current !== submitScope) return;
    updateLocal({ busy: true, error: null, notice: null });
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    if (activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateLocal({ busy: false, error: failure });
      return;
    }
    updateLocal({ busy: false, error: null });
    props.onDeletedHard();
  };

  return (
    <div
      data-testid="orca-bot-settings-panel"
      className="@container/settings-view flex min-h-0 flex-1 flex-col"
    >
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3">
        <Button size="icon-xs" variant="ghost" aria-label={gt`Back`} onClick={onBack}>
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        <button
          type="button"
          className="min-w-0 cursor-pointer truncate font-medium text-xs text-muted-foreground hover:text-foreground"
          onClick={onBack}
        >
          {effectiveServerName}
        </button>
        <span className="shrink-0 text-xs text-muted-foreground @max-[300px]/settings-view:hidden">
          /
        </span>
        <span className="shrink-0 font-semibold text-xs text-foreground @max-[300px]/settings-view:hidden">
          <T>Settings</T>
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4.5 overflow-y-auto px-3 pt-3.5 pb-6">
        {local.error === null ? null : (
          <p
            role="alert"
            className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {local.error}
          </p>
        )}
        {local.notice === null ? null : (
          <p
            role="status"
            className="rounded-md bg-success/10 px-3 py-2 text-xs text-success-foreground"
          >
            {local.notice}
          </p>
        )}

        <div className="flex flex-col gap-2.5 rounded-lg bg-foreground/[0.035] p-3">
          <div className="flex items-center gap-2.5">
            <OrcaBotAvatar
              id={bot.botId}
              name={draftName || effectiveServerName}
              avatar={resolveBotEffectiveAvatar(bot)}
              className="size-8 rounded-lg text-xs"
            />
            <Input
              size="compact"
              value={draftName}
              disabled={!canUpdate || isDeleted || local.busy}
              aria-label={gt`Bot name`}
              className="min-w-0 flex-1"
              onChange={(event) => {
                updateLocal({ nameDraft: event.currentTarget.value, notice: null });
              }}
            />
          </div>
          {nameDirty || (local.nameDraft !== null && !nameValid) ? (
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="compact"
                variant="ghost"
                disabled={local.busy}
                onClick={() => updateLocal({ nameDraft: null })}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="compact"
                disabled={!canUpdate || isDeleted || local.busy || !nameValid}
                onClick={() => void saveChanges("name")}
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
              disabled={!canUpdate || isDeleted || local.busy}
              aria-label={gt`Persona`}
              placeholder={gt`Describe this bot's role, tone, and working rules.`}
              onChange={(event) => {
                updateLocal({ personaDraft: event.currentTarget.value, notice: null });
              }}
            />
            {personaDirty ? (
              <div className="flex justify-end gap-1.5">
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={local.busy}
                  onClick={() => updateLocal({ personaDraft: null })}
                >
                  <T>Reset</T>
                </Button>
                <Button
                  size="compact"
                  disabled={!canUpdate || isDeleted || local.busy}
                  onClick={() => void saveChanges("persona")}
                >
                  <T>Save</T>
                </Button>
              </div>
            ) : null}
          </div>
        </SettingsInsetGroup>

        <div className="overflow-hidden rounded-lg bg-foreground/[0.035] p-3">
          <BotMemoryEditor
            environmentId={props.environmentId}
            botId={bot.botId}
            readOnly={isDeleted}
          />
        </div>

        <SettingsInsetGroup title={<T>Session & lifecycle</T>}>
          <SettingsInsetRow
            icon={<RefreshCwIcon aria-hidden="true" />}
            title={<T>Rotate session</T>}
            detail={<T>Start a fresh standalone thread</T>}
            end={
              <Button
                size="compact"
                variant="outline"
                disabled={!canRotate || isDeleted || local.busy}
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
                    disabled={!canRestore || local.busy}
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
                    disabled={!canRemove || local.busy}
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
                  disabled={!canRemove || local.busy}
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

function ConnectedGroupSettingsSections(props: {
  readonly environmentId: EnvironmentId;
  readonly summary: RoomSummary;
  readonly highlightMemberId?: string | undefined;
  readonly canEdit: boolean;
}) {
  const { environmentId, summary } = props;
  const contextQuery = useEnvironmentQuery(
    roomContextEnvironment.context({ environmentId, input: { roomId: summary.room.id } }),
  );
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId, input: {} }),
  );
  const templateById = new Map(
    (templatesQuery.data?.templates ?? []).map((template) => [template.templateId, template]),
  );
  const instanceMembers = roomInstanceMembers(summary.members);
  const hostName = summary.members.find((member) => member.kind === "human")?.name ?? "";
  const overview = contextQuery.data;
  const status = overview !== null ? "ready" : contextQuery.error === null ? "loading" : "failed";
  const projectBound = roomProjectBinding(summary.room) === "project";
  const canEditMembers = props.canEdit && projectBound;
  const [expandedState, setExpandedState] = useState<{
    readonly scope: string | undefined;
    readonly memberId: string | null;
  }>(() => ({
    scope: props.highlightMemberId,
    memberId: props.highlightMemberId ?? null,
  }));
  const expandedMemberId =
    expandedState.scope === props.highlightMemberId
      ? expandedState.memberId
      : (props.highlightMemberId ?? null);

  return (
    <>
      <div className="overflow-hidden rounded-lg bg-foreground/[0.035] [&>section]:border-b-0">
        <RoomFoldersSection
          environmentId={environmentId}
          room={summary.room}
          canEdit={props.canEdit}
        />
      </div>
      <div className="overflow-hidden rounded-lg bg-foreground/[0.035] [&>section]:border-b-0">
        <RoomOrchestrationSection
          environmentId={environmentId}
          room={summary.room}
          members={instanceMembers}
          canEdit={props.canEdit}
        />
      </div>
      <div className="overflow-hidden rounded-lg bg-foreground/[0.035] [&>section]:border-b-0">
        <RoomPinsEditor
          environmentId={environmentId}
          roomId={summary.room.id}
          board={overview?.pins ?? null}
          status={status}
          authorName={hostName}
          canEdit={props.canEdit}
        />
      </div>
      <div className="overflow-hidden rounded-lg bg-foreground/[0.035] [&>section]:border-b-0">
        <RoomScheduledTasksSection environmentId={environmentId} roomId={summary.room.id} />
      </div>
      {instanceMembers.length > 0 ? (
        <SettingsInsetGroup title={<T>Member settings & heartbeats</T>}>
          {instanceMembers.map((member) => {
            const expanded = expandedMemberId === member.memberId;
            return (
              <div
                key={member.memberId}
                data-member-editor-id={member.memberId}
                className="flex flex-col"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  className={cn(
                    "flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 px-3 py-1.5 text-start outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent/60",
                    props.highlightMemberId === member.memberId && "bg-accent/70",
                  )}
                  onClick={() =>
                    setExpandedState({
                      scope: props.highlightMemberId,
                      memberId: expanded ? null : member.memberId,
                    })
                  }
                >
                  <OrcaBotAvatar
                    id={member.sourceBotId ?? member.botId ?? member.memberId}
                    name={member.name}
                    className="size-4 shrink-0 rounded-full text-4xs"
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-sm">{member.name}</span>
                  <ChevronRightIcon
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground transition-transform",
                      expanded && "rotate-90",
                    )}
                    aria-hidden="true"
                  />
                </button>
                {expanded ? (
                  <div className="flex flex-col gap-3 border-t border-border/60 px-3 py-3">
                    <MemberInstanceEditor
                      environmentId={environmentId}
                      roomId={summary.room.id}
                      room={summary.room}
                      member={member}
                      template={
                        member.templateId === undefined
                          ? null
                          : (templateById.get(member.templateId) ?? null)
                      }
                      canEdit={canEditMembers}
                    />
                    <RoomHeartbeatEditor
                      environmentId={environmentId}
                      roomId={summary.room.id}
                      member={member}
                      canEdit={canEditMembers}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </SettingsInsetGroup>
      ) : null}
    </>
  );
}

export function OrcaGroupSettingsPanel(props: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly summary: RoomSummary;
  readonly highlightMemberId?: string | undefined;
  readonly canOperate: boolean;
  readonly canAddMember: boolean;
  readonly canArchive: boolean;
  readonly canDelete: boolean;
  readonly onBack: () => void;
  readonly onAddMember: () => void;
  readonly onOpenMember: (memberId: string, botId: string | null) => void;
  readonly onToggleArchive: () => void;
  readonly onDeleteRoom: () => void;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const { summary, onBack } = props;
  const members = activeRoomBotMembers(summary.members);
  const archived = summary.room.archivedAt !== null;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- handles Escape keyboard return from the in-place group settings panel while ignoring editable fields
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      if (isEditableTarget(event.target)) return;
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
        <Button size="icon-xs" variant="ghost" aria-label={gt`Back`} onClick={onBack}>
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        <button
          type="button"
          className="min-w-0 cursor-pointer truncate font-medium text-xs text-muted-foreground hover:text-foreground"
          onClick={onBack}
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
                value={memberHealthLabel(member.health, gt)}
                highlighted={props.highlightMemberId === member.memberId}
                onOpen={() =>
                  props.onOpenMember(member.memberId, member.sourceBotId ?? member.botId)
                }
              />
            ))
          )}
        </SettingsInsetGroup>

        {props.environmentId === undefined ? null : (
          <ConnectedGroupSettingsSections
            environmentId={props.environmentId}
            summary={summary}
            highlightMemberId={props.highlightMemberId}
            canEdit={props.canOperate && !archived}
          />
        )}

        <SettingsInsetGroup title={<T>Danger zone</T>}>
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
