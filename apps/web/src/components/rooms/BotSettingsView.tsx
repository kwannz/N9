// 职责：独立 Bot 详细设置面板（/bots/$botId/settings）：顶部状态栏 + 聚合待审批条 + 4 分组 Tab（身份与模型、记忆、房间与会话、版本与危险区）。
// 边界：只读 bots.get / rooms.list / botTemplates.list / scheduledTasksLive，写操作经 bots.update / bots.rotateSession / bots.remove / bots.restore / bots.upgrade / rooms.removeMemberInstance / rooms.acceptPending。
// 不变量：未保存草稿按 environmentId+botId 隔离；无写权限或已删 Bot 时整页只读；保存身份与模型变更后自动刷新关联房间。
import {
  roomEnvelopePayload,
  roomProjectBinding,
  type Bot,
  type EnvironmentId,
  type ModelSelection,
  type RoomId,
  type RoomMember,
  type RoomMemberInstanceId,
  type RoomMemberOverrides,
  type RoomSummary,
  type RuntimeMode,
  type ThreadId,
} from "@n9tools/contracts";
import {
  roomInstanceMembers,
  roomMemberSessionState,
  roomMemberThreadIds,
  type RoomInstanceMember,
} from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArchiveRestoreIcon,
  ArrowUpRightIcon,
  CalendarClockIcon,
  HeartPulseIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  UserMinusIcon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  botModelChoices,
  findBotModelChoiceForSelection,
  type BotModelChoice,
} from "../chat/threadN9BotsPanel.logic";
import {
  runtimeModeConfig,
  runtimeModeDenial,
  runtimeModeOptions,
} from "../chat/runtimeModeConfig";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BotMemoryEditor } from "./BotMemoryEditor";
import { BotNotesEditor } from "./BotNotesEditor";
import { BotUpgradeDialog } from "./BotUpgradeDialog";
import { MemberModelFields } from "./MemberModelFields";
import {
  explicitReasoningValueFor,
  modelKeyOfSelection,
  modelSelectionForDraft,
} from "./memberModelDraft";
import { botEnvironment, botTemplateEnvironment, roomEnvironment } from "./roomAtoms";
import { roomCommandFailure, roomCommandFailureLocalized } from "./roomCommandResult";

const ALWAYS_ALLOWED = Atom.make(true);

type BotSettingsTab = "identity" | "memory" | "rooms" | "danger";

interface BotIdentityDraft {
  readonly name: string;
  readonly avatar: string;
  readonly persona: string;
  readonly systemPrompt: string;
  readonly specialty: string;
  readonly defaultModelKey: string;
  readonly reasoningValue: string | null;
  readonly runtimeModeLimit: RuntimeMode;
  readonly allowMcp: boolean;
  readonly allowedToolsText: string;
}

function resolveEffectiveBotField<T>(
  baseValue: T,
  override:
    | { readonly mode: "inherit" }
    | { readonly mode: "override"; readonly value: T }
    | undefined,
): T {
  return override !== undefined && override.mode === "override" ? override.value : baseValue;
}

function parseAllowedToolsText(raw: string): ReadonlyArray<string> | null {
  const items = raw
    .split(/[\n,]/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length === 0 ? null : Array.from(new Set(items));
}

function identityDraftFromBot(bot: Bot, choices: ReadonlyArray<BotModelChoice>): BotIdentityDraft {
  const effectiveModel = resolveEffectiveBotField(
    bot.baseline.defaultModel,
    bot.overrides.defaultModel,
  );
  const effectiveChoice = findBotModelChoiceForSelection(choices, effectiveModel, {
    requireInstance: true,
  });
  const overrideModel =
    bot.overrides.defaultModel?.mode === "override" ? bot.overrides.defaultModel.value : null;
  const modelKey =
    overrideModel === null
      ? "inherit"
      : (effectiveChoice?.key ?? modelKeyOfSelection(overrideModel));
  const reasoningValue =
    overrideModel === null ? null : explicitReasoningValueFor(effectiveChoice, overrideModel);
  const avatar = resolveEffectiveBotField(bot.baseline.avatar ?? null, bot.overrides.avatar);
  const persona = resolveEffectiveBotField(bot.baseline.persona, bot.overrides.persona);
  const systemPrompt = resolveEffectiveBotField(
    bot.baseline.systemPrompt ?? null,
    bot.overrides.systemPrompt,
  );
  const specialty = resolveEffectiveBotField(
    bot.baseline.specialty ?? null,
    bot.overrides.specialty,
  );
  const runtimeModeLimit = resolveEffectiveBotField(
    bot.baseline.runtimeModeLimit,
    bot.overrides.runtimeModeLimit,
  );
  const allowMcp = resolveEffectiveBotField(bot.baseline.allowMcp, bot.overrides.allowMcp);
  const allowedTools = resolveEffectiveBotField(
    bot.baseline.allowedTools ?? null,
    bot.overrides.allowedTools,
  );
  return {
    name: bot.name,
    avatar: avatar ?? "",
    persona,
    systemPrompt: systemPrompt ?? "",
    specialty: specialty ?? "",
    defaultModelKey: modelKey,
    reasoningValue,
    runtimeModeLimit,
    allowMcp,
    allowedToolsText: allowedTools === null ? "" : allowedTools.join("\n"),
  };
}

function isRuntimeMode(value: unknown): value is RuntimeMode {
  return runtimeModeOptions.includes(value as RuntimeMode);
}

interface JoinedRoomEntry {
  readonly summary: RoomSummary;
  readonly member: RoomInstanceMember;
}

function memberOverridesSummary(
  member: RoomMember,
  m: ReturnType<typeof useMessages>,
): ReadonlyArray<string> {
  const tags: string[] = [];
  if (member.overrides?.defaultModel?.mode === "override") {
    tags.push(m(msg("Custom model")));
  }
  if (member.overrides?.runtimeModeLimit?.mode === "override") {
    tags.push(
      m(
        msg`Permissions: ${{ mode: m(runtimeModeConfig[member.overrides.runtimeModeLimit.value].label) }}`,
      ),
    );
  }
  if (member.overrides?.allowMcp?.mode === "override") {
    tags.push(member.overrides.allowMcp.value ? m(msg("MCP allowed")) : m(msg("MCP blocked")));
  }
  if (member.folderAccess?.kind === "none") {
    tags.push(m(msg("No folder access")));
  } else if (member.folderAccess?.kind === "subset") {
    tags.push(m(msg`Folder subset (${{ count: member.folderAccess.folders.length }})`));
  }
  return tags;
}

export function BotSettingsView(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const settings = useEnvironmentSettings(props.environmentId);
  const managedPolicy = useManagedPolicy(props.environmentId);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const modelProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({
      environmentId: props.environmentId,
      input: { includeDeleted: true },
    }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const canUpdate = useAtomValue(
    botEnvironment.update.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    botEnvironment.remove.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRestore = useAtomValue(
    botEnvironment.restore.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUpgrade = useAtomValue(
    botEnvironment.upgrade.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRotate = useAtomValue(
    botEnvironment.rotateSession.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemoveMember = useAtomValue(
    roomEnvironment.removeMemberInstance.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canAcceptPending = useAtomValue(
    roomEnvironment.acceptPending.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const updateBotCommand = useAtomCommand(botEnvironment.update, { reportFailure: false });
  const removeBotCommand = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const restoreBotCommand = useAtomCommand(botEnvironment.restore, { reportFailure: false });
  const rotateSessionCommand = useAtomCommand(botEnvironment.rotateSession, {
    reportFailure: false,
  });
  const removeMemberCommand = useAtomCommand(roomEnvironment.removeMemberInstance, {
    reportFailure: false,
  });
  const acceptPendingCommand = useAtomCommand(roomEnvironment.acceptPending, {
    reportFailure: false,
  });

  const [activeTab, setActiveTab] = useState<BotSettingsTab>("identity");
  const [draftState, setDraftState] = useState<{
    readonly key: string;
    readonly draft: BotIdentityDraft;
  } | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);

  if (botQuery.error !== null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="alert" className="max-w-sm text-destructive text-sm">
          {botQuery.error}
        </p>
        <Button size="compact" variant="outline" onClick={() => botQuery.refresh()}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  const bot = botQuery.data;
  if (bot === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="status" className="max-w-sm text-muted-foreground text-sm">
          {botQuery.isPending ? <T>Loading Bot…</T> : <T>That Bot is not available.</T>}
        </p>
      </div>
    );
  }

  const isDeleted = bot.status === "deleted";
  const canEdit = canUpdate && !isDeleted;
  const modelChoices = botModelChoices(modelProviders, settings, {
    projectId: null,
    includeProjectEnabledInstances: true,
  });
  const savedDraft = identityDraftFromBot(bot, modelChoices);
  const draftScopeKey = `${props.environmentId}:${bot.botId}`;
  const draft = draftState?.key === draftScopeKey ? draftState.draft : savedDraft;
  const updateDraft = (patch: Partial<BotIdentityDraft>) => {
    setSaveMessage(null);
    setActionError(null);
    setDraftState({ key: draftScopeKey, draft: { ...draft, ...patch } });
  };
  const dirty =
    draft.name !== savedDraft.name ||
    draft.avatar !== savedDraft.avatar ||
    draft.persona !== savedDraft.persona ||
    draft.systemPrompt !== savedDraft.systemPrompt ||
    draft.specialty !== savedDraft.specialty ||
    draft.defaultModelKey !== savedDraft.defaultModelKey ||
    draft.reasoningValue !== savedDraft.reasoningValue ||
    draft.runtimeModeLimit !== savedDraft.runtimeModeLimit ||
    draft.allowMcp !== savedDraft.allowMcp ||
    draft.allowedToolsText !== savedDraft.allowedToolsText;

  const savedModelOverride: ModelSelection | null =
    bot.overrides.defaultModel?.mode === "override" ? bot.overrides.defaultModel.value : null;
  const policyLimitMessage = runtimeModeDenial(managedPolicy, draft.runtimeModeLimit, m);

  const allRooms = roomsQuery.data?.rooms ?? [];
  const joinedRooms: Array<JoinedRoomEntry> = [];
  for (const summary of allRooms) {
    for (const member of roomInstanceMembers(summary.members)) {
      if (member.sourceBotId === bot.botId || member.botId === bot.botId) {
        joinedRooms.push({ summary, member });
      }
    }
  }
  const activeJoinedRooms = joinedRooms.filter((entry) => entry.summary.room.archivedAt === null);

  // Aggregate pending approvals across all rooms this Bot belongs to and its standalone thread.
  const threadApprovals: Array<{
    readonly threadId: ThreadId;
    readonly label: string;
    readonly roomName: string | null;
  }> = [];
  const seenApprovalThreads = new Set<string>();
  const maybeAddThreadApproval = (
    threadId: ThreadId | null | undefined,
    roomName: string | null,
  ) => {
    if (threadId == null || seenApprovalThreads.has(threadId)) return;
    const thread = snapshot?.threads.find((candidate) => candidate.id === threadId);
    if (thread?.pendingRuntimeRequest == null) return;
    seenApprovalThreads.add(threadId);
    threadApprovals.push({
      threadId,
      label: thread.title,
      roomName,
    });
  };
  maybeAddThreadApproval(bot.standaloneThreadId, null);
  for (const { summary, member } of activeJoinedRooms) {
    for (const threadId of roomMemberThreadIds(member)) {
      maybeAddThreadApproval(threadId, summary.room.name);
    }
  }

  const roomProposals: Array<{
    readonly roomId: RoomId;
    readonly roomName: string;
    readonly deliveryId: RoomSummary["state"]["pending"][number]["deliveryId"];
    readonly summaryText: string;
  }> = [];
  for (const { summary, member } of activeJoinedRooms) {
    for (const pending of summary.state.pending) {
      if (pending.status !== "proposal" || pending.epoch !== summary.state.epoch) continue;
      if (
        pending.targetMemberId === member.memberId ||
        pending.senderMemberId === member.memberId
      ) {
        roomProposals.push({
          roomId: summary.room.id,
          roomName: summary.room.name,
          deliveryId: pending.deliveryId,
          summaryText: roomEnvelopePayload(pending.text),
        });
      }
    }
  }
  const totalPendingApprovals = threadApprovals.length + roomProposals.length;

  const template =
    (templatesQuery.data?.templates ?? []).find(
      (candidate) => candidate.templateId === bot.templateId,
    ) ?? null;
  const isBackedByTemplate = template !== null && template.source.kind !== "bot_snapshot";
  const latestVersion =
    bot.latestTemplateVersion ?? (isBackedByTemplate ? template.headVersion : null);
  const upgradeAvailable =
    bot.templateUpgradeAvailable === true ||
    (isBackedByTemplate &&
      template.status === "active" &&
      latestVersion !== null &&
      latestVersion > bot.pinnedVersion);

  const joinedRoomIds = new Set(joinedRooms.map((entry) => entry.summary.room.id));
  const relatedScheduledTasks = (scheduledTasksQuery.data?.tasks ?? []).filter(
    (task) => task.roomId != null && joinedRoomIds.has(task.roomId),
  );

  const standaloneMeta = bot.standaloneThread ?? null;
  const standaloneProject =
    standaloneMeta?.projectId == null
      ? null
      : (snapshot?.projects.find((project) => project.id === standaloneMeta.projectId) ?? null);
  const effectiveAvatar = resolveEffectiveBotField(
    bot.baseline.avatar ?? null,
    bot.overrides.avatar,
  );

  const saveIdentity = async () => {
    if (!canEdit || saveBusy || !dirty || draft.name.trim().length === 0) return;
    setSaveBusy(true);
    setActionError(null);
    setSaveMessage(null);
    const trimmedAvatar = draft.avatar.trim();
    const nextAvatar = trimmedAvatar.length > 0 ? trimmedAvatar : null;
    const nextSystemPrompt = draft.systemPrompt.trim().length > 0 ? draft.systemPrompt : null;
    const trimmedSpecialty = draft.specialty.trim();
    const nextSpecialty = trimmedSpecialty.length > 0 ? trimmedSpecialty : null;
    const nextAllowedTools = parseAllowedToolsText(draft.allowedToolsText);
    const nextDefaultModel =
      draft.defaultModelKey === "inherit"
        ? { mode: "inherit" as const }
        : (() => {
            const selection = modelSelectionForDraft({
              modelKey: draft.defaultModelKey,
              reasoningValue: draft.reasoningValue,
              choices: modelChoices,
              savedOverride: savedModelOverride,
            });
            return selection === null ? undefined : { mode: "override" as const, value: selection };
          })();
    const overrides: RoomMemberOverrides = {
      ...bot.overrides,
      persona:
        draft.persona === bot.baseline.persona
          ? { mode: "inherit" }
          : { mode: "override", value: draft.persona },
      avatar:
        nextAvatar === (bot.baseline.avatar ?? null)
          ? { mode: "inherit" }
          : { mode: "override", value: nextAvatar },
      systemPrompt:
        nextSystemPrompt === (bot.baseline.systemPrompt ?? null)
          ? { mode: "inherit" }
          : { mode: "override", value: nextSystemPrompt },
      specialty:
        nextSpecialty === (bot.baseline.specialty ?? null)
          ? { mode: "inherit" }
          : { mode: "override", value: nextSpecialty },
      ...(nextDefaultModel === undefined ? {} : { defaultModel: nextDefaultModel }),
      runtimeModeLimit:
        draft.runtimeModeLimit === bot.baseline.runtimeModeLimit
          ? { mode: "inherit" }
          : { mode: "override", value: draft.runtimeModeLimit },
      allowMcp:
        draft.allowMcp === bot.baseline.allowMcp
          ? { mode: "inherit" }
          : { mode: "override", value: draft.allowMcp },
      allowedTools:
        JSON.stringify(nextAllowedTools) === JSON.stringify(bot.baseline.allowedTools ?? null)
          ? { mode: "inherit" }
          : { mode: "override", value: nextAllowedTools },
    };
    const result = await updateBotCommand({
      environmentId: props.environmentId,
      input: {
        botId: bot.botId,
        name: draft.name.trim(),
        overrides,
      },
    });
    setSaveBusy(false);
    const failure = roomCommandFailureLocalized(result, m);
    if (failure !== null) {
      setActionError(failure);
      return;
    }
    setDraftState(null);
    roomsQuery.refresh();
    setSaveMessage(
      m(msg("Saved. Changes sync automatically to active rooms without local overrides.")),
    );
  };

  const rotateStandaloneSession = async () => {
    if (!canRotate || isDeleted || rotateBusy) return;
    setRotateBusy(true);
    setActionError(null);
    const result = await rotateSessionCommand({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setRotateBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  const removeFromRoom = async (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
    roomName: string,
  ) => {
    if (!canRemoveMember) return;
    const confirmed = await (requestConfirmDialog(
      gt`Remove ${{ name: bot.name }} from ${{ room: roomName }}? Its past messages remain in the room timeline.`,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setActionError(null);
    const result = await removeMemberCommand({
      environmentId: props.environmentId,
      input: { roomId, instanceId },
    });
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  const softDeleteBot = async () => {
    if (!canRemove || lifecycleBusy) return;
    const activeCount = activeJoinedRooms.length;
    const confirmMessage =
      activeCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: activeCount }, { one: part`${{ count: activeCount }} active room`, other: part`${{ count: activeCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setLifecycleBusy(true);
    setActionError(null);
    const result = await removeBotCommand({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setActionError(failure);
      return;
    }
    roomsQuery.refresh();
  };

  const restoreBot = async () => {
    if (!canRestore || lifecycleBusy) return;
    setLifecycleBusy(true);
    setActionError(null);
    const result = await restoreBotCommand({
      environmentId: props.environmentId,
      input: { botId: bot.botId },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  const hardDeleteBot = async () => {
    if (!canRemove || lifecycleBusy) return;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setLifecycleBusy(true);
    setActionError(null);
    const result = await removeBotCommand({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    setLifecycleBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setActionError(failure);
      return;
    }
    roomsQuery.refresh();
    void navigate({ to: "/bots", search: { env: props.environmentId }, replace: true });
  };

  const acceptProposal = async (
    roomId: RoomId,
    deliveryId: RoomSummary["state"]["pending"][number]["deliveryId"],
  ) => {
    if (!canAcceptPending) return;
    setActionError(null);
    const result = await acceptPendingCommand({
      environmentId: props.environmentId,
      input: { roomId, deliveryId },
    });
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  const initialGlyph =
    effectiveAvatar !== null && effectiveAvatar.length <= 4
      ? effectiveAvatar
      : (bot.name.trim()[0]?.toLocaleUpperCase() ?? "?");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 font-semibold text-primary text-sm">
            {initialGlyph}
          </span>
          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate font-semibold text-base">{bot.name}</h2>
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-0.5 text-3xs font-medium",
                  isDeleted
                    ? "bg-destructive/15 text-destructive"
                    : "bg-success/10 text-success-foreground",
                )}
              >
                {isDeleted ? <T>Deleted</T> : <T>Active</T>}
              </span>
              {isBackedByTemplate ? (
                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                  {`v${bot.pinnedVersion}`}
                </span>
              ) : null}
              {upgradeAvailable ? (
                <span className="shrink-0 rounded-full bg-info/10 px-1.5 py-0.5 text-3xs text-info-foreground">
                  <T>Update available</T>
                </span>
              ) : null}
            </div>
            <span className="truncate text-muted-foreground text-xs">
              <T>Bot settings</T>
            </span>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="compact"
            variant="outline"
            render={
              <Link
                to="/bots/$botId"
                params={{ botId: bot.botId }}
                search={{ env: props.environmentId }}
              />
            }
          >
            <MessageSquareIcon aria-hidden />
            <T>Conversation</T>
          </Button>
        </div>
      </div>

      {isDeleted ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-xs"
        >
          <span className="text-destructive">
            <T>This Bot is deleted and read-only. Restore it to edit settings or chat again.</T>
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="compact"
              disabled={!canRestore || lifecycleBusy}
              onClick={() => void restoreBot()}
            >
              <ArchiveRestoreIcon aria-hidden />
              <T>Restore</T>
            </Button>
            <Button
              type="button"
              size="compact"
              variant="destructive-outline"
              disabled={!canRemove || lifecycleBusy}
              onClick={() => void hardDeleteBot()}
            >
              <Trash2Icon aria-hidden />
              <T>Delete permanently</T>
            </Button>
          </div>
        </div>
      ) : null}

      {totalPendingApprovals > 0 ? (
        <section
          aria-label={gt`Pending approvals`}
          data-testid="bot-pending-approvals"
          className="flex flex-col gap-2 border-b border-warning/40 bg-warning/5 px-4 py-2.5"
        >
          <div className="flex items-center gap-1.5 font-medium text-warning-foreground text-xs">
            <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden />
            <span>
              {m(
                msg`${plural({ count: totalPendingApprovals }, { one: part`${{ count: totalPendingApprovals }} approval`, other: part`${{ count: totalPendingApprovals }} approvals` })} waiting for you`,
              )}
            </span>
          </div>
          <ul className="flex flex-col gap-1.5">
            {threadApprovals.map((item) => (
              <li
                key={item.threadId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs"
              >
                <span className="min-w-0 flex-1 truncate">
                  {item.roomName === null
                    ? m(msg`Direct chat · ${{ title: item.label }}`)
                    : `${item.roomName} · ${item.label}`}
                </span>
                <Button
                  size="compact"
                  variant="outline"
                  render={
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId: props.environmentId, threadId: item.threadId }}
                    />
                  }
                >
                  <T>Review in thread</T>
                </Button>
              </li>
            ))}
            {roomProposals.map((proposal) => (
              <li
                key={`${proposal.roomId}:${proposal.deliveryId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs"
              >
                <span className="min-w-0 flex-1 truncate">
                  {`${proposal.roomName}: ${proposal.summaryText}`}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="compact"
                    variant="outline"
                    render={
                      <Link
                        to="/rooms/$roomId"
                        params={{ roomId: proposal.roomId }}
                        search={{ env: props.environmentId }}
                      />
                    }
                  >
                    <T>Open room</T>
                  </Button>
                  <Button
                    size="compact"
                    disabled={!canAcceptPending}
                    onClick={() => void acceptProposal(proposal.roomId, proposal.deliveryId)}
                  >
                    <T>Accept</T>
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="border-b border-border/60 px-4 py-2">
        <ToggleGroup
          aria-label={gt`Bot settings sections`}
          value={[activeTab]}
          onValueChange={(next) => {
            const value = next[0];
            if (
              value === "identity" ||
              value === "memory" ||
              value === "rooms" ||
              value === "danger"
            ) {
              setActiveTab(value);
            }
          }}
        >
          <Toggle value="identity">
            <T>Identity & Model</T>
          </Toggle>
          <Toggle value="memory">
            <T>Memory</T>
          </Toggle>
          <Toggle value="rooms">
            <T>Rooms & Sessions</T>
          </Toggle>
          <Toggle value="danger">
            <T>Version & Danger Zone</T>
          </Toggle>
        </ToggleGroup>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {actionError === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        )}
        {saveMessage === null ? null : (
          <p role="status" className="text-sm text-success-foreground">
            {saveMessage}
          </p>
        )}
        {!canUpdate && !isDeleted ? (
          <p role="status" className="text-muted-foreground text-xs">
            <T>Read-only connection: Bot settings cannot be changed here.</T>
          </p>
        ) : null}

        {activeTab === "identity" ? (
          <form
            className="flex max-w-2xl flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void saveIdentity();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Name</T>
                </span>
                <Input
                  value={draft.name}
                  disabled={!canEdit || saveBusy}
                  onChange={(event) => updateDraft({ name: event.currentTarget.value })}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Avatar</T>
                </span>
                <Input
                  value={draft.avatar}
                  disabled={!canEdit || saveBusy}
                  placeholder={gt`Optional: emoji or image URL`}
                  onChange={(event) => updateDraft({ avatar: event.currentTarget.value })}
                />
              </label>
            </div>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Persona (SOUL)</T>
              </span>
              <Textarea
                rows={4}
                value={draft.persona}
                disabled={!canEdit || saveBusy}
                placeholder={gt`Describe this Bot's role, tone, and working style.`}
                onChange={(event) => updateDraft({ persona: event.currentTarget.value })}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>System prompt</T>
              </span>
              <Textarea
                rows={3}
                value={draft.systemPrompt}
                disabled={!canEdit || saveBusy}
                placeholder={gt`Optional system instructions sent on every turn.`}
                onChange={(event) => updateDraft({ systemPrompt: event.currentTarget.value })}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Specialty</T>
              </span>
              <Input
                value={draft.specialty}
                disabled={!canEdit || saveBusy}
                placeholder={gt`Optional short specialty label`}
                onChange={(event) => updateDraft({ specialty: event.currentTarget.value })}
              />
            </label>

            <MemberModelFields
              choices={modelChoices}
              providers={modelProviders}
              settings={settings}
              inheritModel={bot.baseline.defaultModel}
              inheritLabel={m(msg("Baseline default"))}
              modelKey={draft.defaultModelKey}
              reasoningValue={draft.reasoningValue}
              savedOverride={savedModelOverride}
              disabled={!canEdit || saveBusy}
              onChange={(next) =>
                updateDraft({
                  defaultModelKey: next.modelKey,
                  reasoningValue: next.reasoningValue,
                })
              }
            />

            <div className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Default runtime mode limit</T>
              </span>
              <Select
                value={draft.runtimeModeLimit}
                disabled={!canEdit || saveBusy}
                onValueChange={(value) => {
                  if (isRuntimeMode(value)) updateDraft({ runtimeModeLimit: value });
                }}
              >
                <SelectTrigger aria-label={gt`Default runtime mode limit`}>
                  <SelectValue>{m(runtimeModeConfig[draft.runtimeModeLimit].label)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {runtimeModeOptions.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {m(runtimeModeConfig[mode].label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {policyLimitMessage === undefined ? null : (
                <p role="status" className="text-xs text-info-foreground">
                  {policyLimitMessage}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Allow MCP tools</T>
              </span>
              <Select
                value={draft.allowMcp ? "allowed" : "blocked"}
                disabled={!canEdit || saveBusy}
                onValueChange={(value) => updateDraft({ allowMcp: value === "allowed" })}
              >
                <SelectTrigger aria-label={gt`Allow MCP tools`}>
                  <SelectValue>{draft.allowMcp ? <T>Allowed</T> : <T>Blocked</T>}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="allowed">
                    <T>Allowed</T>
                  </SelectItem>
                  <SelectItem value="blocked">
                    <T>Blocked</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>

            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Allowed tools</T>
              </span>
              <Textarea
                rows={2}
                value={draft.allowedToolsText}
                disabled={!canEdit || saveBusy}
                placeholder={gt`Optional: one tool name per line (leave blank to allow all permitted tools)`}
                onChange={(event) => updateDraft({ allowedToolsText: event.currentTarget.value })}
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
              <p className="text-muted-foreground text-xs">
                <T>
                  Saving automatically syncs to active rooms that have not overridden these fields.
                </T>
              </p>
              <Button
                type="submit"
                disabled={!canEdit || saveBusy || !dirty || draft.name.trim().length === 0}
              >
                {saveBusy ? <T>Saving…</T> : <T>Save changes</T>}
              </Button>
            </div>
          </form>
        ) : null}

        {activeTab === "memory" ? (
          <div className="flex max-w-2xl flex-col gap-6">
            <BotMemoryEditor
              environmentId={props.environmentId}
              botId={bot.botId}
              readOnly={isDeleted}
            />
            <section className="flex flex-col gap-2 border-t border-border/60 pt-4">
              <h3 className="font-medium text-sm">
                <T>Room-specific notes</T>
              </h3>
              <p className="text-muted-foreground text-xs">
                <T>Instance notes stored for this Bot inside individual rooms.</T>
              </p>
              {joinedRooms.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  <T>This Bot has not joined any rooms yet.</T>
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {joinedRooms.map(({ summary, member }) => (
                    <details
                      key={`${summary.room.id}:${member.instanceId}`}
                      className="rounded-md border border-border/60 px-3 py-2"
                    >
                      <summary className="cursor-pointer font-medium text-sm">
                        {summary.room.name}
                      </summary>
                      <div className="mt-2">
                        <BotNotesEditor
                          environmentId={props.environmentId}
                          roomId={summary.room.id}
                          instanceId={member.instanceId}
                          name={member.name}
                          canEdit={summary.room.archivedAt === null && !isDeleted}
                        />
                      </div>
                    </details>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : null}

        {activeTab === "rooms" ? (
          <div className="flex max-w-2xl flex-col gap-6">
            <section className="flex flex-col gap-2">
              <h3 className="font-medium text-sm">
                <T>Direct chat session</T>
              </h3>
              <div className="flex flex-col gap-2 rounded-md border border-border/60 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="font-medium text-xs">
                      <T>Workspace binding</T>
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {standaloneMeta === null ? (
                        <T>No standalone session started yet.</T>
                      ) : standaloneMeta.bindingKind === "scratch" ? (
                        <T>Isolated scratch workspace</T>
                      ) : (
                        m(
                          msg`Mounted folder: ${{ name: standaloneProject?.title ?? standaloneMeta.projectId ?? "" }}`,
                        )
                      )}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {bot.standaloneThreadId === null ? null : (
                      <Button
                        size="compact"
                        variant="outline"
                        render={
                          <Link
                            to="/$environmentId/$threadId"
                            params={{
                              environmentId: props.environmentId,
                              threadId: bot.standaloneThreadId,
                            }}
                          />
                        }
                      >
                        <ArrowUpRightIcon aria-hidden />
                        <T>Open full thread</T>
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      disabled={!canRotate || isDeleted || rotateBusy}
                      onClick={() => void rotateStandaloneSession()}
                    >
                      <RefreshCwIcon aria-hidden />
                      {rotateBusy ? <T>Rotating…</T> : <T>Rotate session</T>}
                    </Button>
                  </div>
                </div>
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="font-medium text-sm">
                <T>Joined rooms</T>
              </h3>
              {joinedRooms.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  <T>This Bot is not in any rooms yet.</T>
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {joinedRooms.map(({ summary, member }) => {
                    const sessionState = roomMemberSessionState(member, snapshot);
                    const overrides = memberOverridesSummary(member, m);
                    const roomArchived = summary.room.archivedAt !== null;
                    const projectBound = roomProjectBinding(summary.room) === "project";
                    return (
                      <li
                        key={`${summary.room.id}:${member.instanceId}`}
                        className="flex flex-col gap-1.5 rounded-md border border-border/60 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-sm">
                              {summary.room.name}
                            </span>
                            {roomArchived ? (
                              <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                                <T>Archived</T>
                              </span>
                            ) : summary.state.paused ? (
                              <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                                <T>Stopped</T>
                              </span>
                            ) : null}
                            <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                              {sessionState.status}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              size="compact"
                              variant="outline"
                              render={
                                <Link
                                  to="/rooms/$roomId"
                                  params={{ roomId: summary.room.id }}
                                  search={{ env: props.environmentId }}
                                />
                              }
                            >
                              <T>Open room</T>
                            </Button>
                            {!roomArchived ? (
                              <Button
                                type="button"
                                size="compact"
                                variant="destructive-outline"
                                disabled={!canRemoveMember || !projectBound}
                                onClick={() =>
                                  void removeFromRoom(
                                    summary.room.id,
                                    member.instanceId,
                                    summary.room.name,
                                  )
                                }
                              >
                                <UserMinusIcon aria-hidden />
                                <T>Remove</T>
                              </Button>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
                          {overrides.length === 0 ? (
                            <span>
                              <T>Inherits all Bot defaults</T>
                            </span>
                          ) : (
                            overrides.map((tag) => (
                              <span
                                key={tag}
                                className="rounded bg-muted px-1.5 py-0.5 text-3xs text-foreground"
                              >
                                {tag}
                              </span>
                            ))
                          )}
                          {member.heartbeat?.enabled ? (
                            <span className="inline-flex items-center gap-1">
                              <HeartPulseIcon className="size-3" aria-hidden />
                              {m(msg`Heartbeat: ${{ preset: member.heartbeat.preset }}`)}
                            </span>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium text-sm">
                  <T>Related scheduled tasks</T>
                </h3>
                <Button
                  size="compact"
                  variant="ghost"
                  render={
                    <Link
                      to="/settings/scheduled-tasks"
                      search={{ environmentId: props.environmentId }}
                    />
                  }
                >
                  <T>Manage</T>
                </Button>
              </div>
              {relatedScheduledTasks.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  <T>No scheduled tasks target this Bot's rooms.</T>
                </p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {relatedScheduledTasks.map((task) => {
                    const roomName =
                      joinedRooms.find((entry) => entry.summary.room.id === task.roomId)?.summary
                        .room.name ?? task.roomId;
                    return (
                      <li
                        key={task.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <CalendarClockIcon
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <span className="truncate font-medium">{task.title}</span>
                          <span className="text-muted-foreground">{`· ${roomName}`}</span>
                        </div>
                        <span className="text-muted-foreground">
                          {scheduleLabel(
                            task.schedule,
                            timestampFormat,
                            scheduledTasksQuery.data?.timeZone,
                            task.nextRunAt,
                            m,
                          )}
                          {!task.enabled
                            ? ` · ${m(msg({ context: "automation state" })`paused`)}`
                            : ""}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        ) : null}

        {activeTab === "danger" ? (
          <div className="flex max-w-2xl flex-col gap-6">
            <section className="flex flex-col gap-2 rounded-md border border-border/60 p-4">
              <h3 className="font-medium text-sm">
                <T>Template version</T>
              </h3>
              {isBackedByTemplate && template !== null ? (
                <>
                  <p className="text-muted-foreground text-xs">
                    {m(
                      msg`Template: ${{ name: template.name }} · Pinned to v${{ version: bot.pinnedVersion }}`,
                    )}
                    {latestVersion !== null
                      ? ` · ${m(msg`Latest: v${{ version: latestVersion }}`)}`
                      : ""}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="compact"
                      variant={upgradeAvailable ? "default" : "outline"}
                      disabled={!canUpgrade || isDeleted || template.status !== "active"}
                      onClick={() => setUpgradeOpen(true)}
                    >
                      {upgradeAvailable ? (
                        <T>Review & upgrade template</T>
                      ) : (
                        <T>Check template diff</T>
                      )}
                    </Button>
                  </div>
                </>
              ) : (
                <p className="text-muted-foreground text-xs">
                  <T>
                    This Bot uses its own custom configuration and is not linked to a shared
                    template.
                  </T>
                </p>
              )}
            </section>

            <section className="flex flex-col gap-3 rounded-md border border-destructive/40 p-4">
              <div className="flex items-center gap-1.5 font-medium text-destructive text-sm">
                <AlertTriangleIcon className="size-4 shrink-0" aria-hidden />
                <h3>
                  <T>Danger zone</T>
                </h3>
              </div>
              {isDeleted ? (
                <div className="flex flex-col gap-3">
                  <p className="text-muted-foreground text-xs">
                    <T>
                      This Bot is in the deleted state. Restore it to resume chatting, or delete it
                      permanently to remove its settings and shared memory.
                    </T>
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="compact"
                      disabled={!canRestore || lifecycleBusy}
                      onClick={() => void restoreBot()}
                    >
                      <ArchiveRestoreIcon aria-hidden />
                      <T>Restore Bot</T>
                    </Button>
                    <Button
                      type="button"
                      size="compact"
                      variant="destructive-outline"
                      disabled={!canRemove || lifecycleBusy}
                      onClick={() => void hardDeleteBot()}
                    >
                      <Trash2Icon aria-hidden />
                      <T>Delete permanently</T>
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  <p className="text-muted-foreground text-xs">
                    {activeJoinedRooms.length > 0
                      ? gt`Deleting this Bot stops active runs and removes it from ${plural({ count: activeJoinedRooms.length }, { one: part`${{ count: activeJoinedRooms.length }} active room`, other: part`${{ count: activeJoinedRooms.length }} active rooms` })}. You can restore it later or delete it permanently from the deleted Bots view.`
                      : gt`Deleting this Bot stops active runs. You can restore it later or delete it permanently from the deleted Bots view.`}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="compact"
                      variant="destructive-outline"
                      disabled={!canRemove || lifecycleBusy}
                      onClick={() => void softDeleteBot()}
                    >
                      <Trash2Icon aria-hidden />
                      <T>Delete Bot</T>
                    </Button>
                  </div>
                </div>
              )}
            </section>
          </div>
        ) : null}
      </div>

      {upgradeOpen && isBackedByTemplate && template !== null ? (
        <BotUpgradeDialog
          environmentId={props.environmentId}
          bot={bot}
          template={template}
          open={upgradeOpen}
          onOpenChange={setUpgradeOpen}
          canUpgrade={canUpgrade && !isDeleted}
          onUpgraded={() => {
            setDraftState(null);
            roomsQuery.refresh();
          }}
        />
      ) : null}
    </div>
  );
}
