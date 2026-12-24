// 职责：房间成员的实例级配置编辑器：展示 pinnedVersion 与模板新版本，编辑运行模式上限、MCP 开关与目录授权子集。
// 边界：只调用 rooms.updateMemberInstance / rooms.rotateMemberSession；不修改模板本身。
import {
  effectiveInstanceFolders,
  effectiveInstanceFoldersForBoundProject,
  isRuntimeModeAbove,
  memberFolderAccessIncludesProject,
  roomProjectBinding,
  type BotTemplate,
  type EnvironmentId,
  type MemberFolderAccess,
  type ProjectId,
  type Room,
  type ModelSelection,
  type RoomId,
  type RoomMemberOverrides,
  type RuntimeMode,
} from "@n9tools/contracts";
import { createModelSelection, withWorkspaceProviderModels } from "@n9tools/shared/model";
import { roomMountedFolders, type RoomInstanceMember } from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { formatModelSelectionLabel } from "../../providerInstances";
import { environmentSnapshotAtom } from "../../state/shell";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  botModelChoices,
  findBotModelChoiceForSelection,
  type BotModelChoice,
} from "../chat/threadN9BotsPanel.logic";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  runtimeModeConfig,
  runtimeModeDenial,
  runtimeModeOptions,
} from "../chat/runtimeModeConfig";
import { MemberFolderAccessFields, type MemberFolderMountOption } from "./MemberFolderAccessFields";
import { MemberUpgradeDialog } from "./MemberUpgradeDialog";
import { roomEnvironment } from "./roomAtoms";
import { roomContextEnvironment } from "./roomContextAtoms";
import { roomCommandFailure } from "./roomCommandResult";

interface MemberDraft {
  readonly runtimeModeLimit: RuntimeMode | "inherit";
  readonly allowMcp: boolean | "inherit";
  readonly folderAccess: MemberFolderAccess;
  readonly defaultModelKey: string;
}

function normalizeFolderAccess(
  folderAccess: MemberFolderAccess,
  boundProjectId: ProjectId | null,
): MemberFolderAccess {
  if (boundProjectId !== null && !memberFolderAccessIncludesProject(folderAccess, boundProjectId)) {
    return { kind: "all_mounted" };
  }
  return folderAccess;
}

function modelKeyOfSelection(selection: ModelSelection): string {
  return `${selection.instanceId}:${selection.model}`;
}

function savedModelKeyForMember(
  member: RoomInstanceMember,
  choices: ReadonlyArray<BotModelChoice>,
): string {
  const override = member.overrides?.defaultModel;
  if (override === undefined || override.mode !== "override") return "inherit";
  const choice = findBotModelChoiceForSelection(choices, override.value, {
    requireInstance: true,
  });
  return choice?.key ?? modelKeyOfSelection(override.value);
}

function draftFromMember(
  member: RoomInstanceMember,
  boundProjectId: ProjectId | null,
  choices: ReadonlyArray<BotModelChoice>,
): MemberDraft {
  const runtimeModeLimit = member.overrides?.runtimeModeLimit;
  const allowMcp = member.overrides?.allowMcp;
  return {
    runtimeModeLimit: runtimeModeLimit?.mode === "override" ? runtimeModeLimit.value : "inherit",
    allowMcp: allowMcp?.mode === "override" ? allowMcp.value : "inherit",
    folderAccess: normalizeFolderAccess(
      member.folderAccess ?? { kind: "all_mounted" },
      boundProjectId,
    ),
    defaultModelKey: savedModelKeyForMember(member, choices),
  };
}

function isRuntimeMode(value: unknown): value is RuntimeMode {
  return runtimeModeOptions.includes(value as RuntimeMode);
}

function modelSelectionForDraft(
  key: string,
  choices: ReadonlyArray<BotModelChoice>,
  initialOverride: ModelSelection | null,
): ModelSelection | null {
  if (key === "inherit") return null;
  const choice = choices.find((candidate) => candidate.key === key);
  if (choice !== undefined) {
    const initialChoice =
      initialOverride === null
        ? null
        : findBotModelChoiceForSelection(choices, initialOverride, {
            requireInstance: true,
          });
    return createModelSelection(
      choice.instanceId,
      choice.model,
      initialChoice?.key === choice.key ? initialOverride?.options : undefined,
    );
  }
  if (initialOverride !== null && key === modelKeyOfSelection(initialOverride)) {
    return initialOverride;
  }
  return null;
}

export function MemberInstanceEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder"> & {
    readonly projectBinding?: Room["projectBinding"];
    readonly runtimeModeCeiling?: Room["runtimeModeCeiling"];
    readonly hostThreadRuntimeMode?: Room["hostThreadRuntimeMode"];
  };
  readonly member: RoomInstanceMember;
  readonly template: BotTemplate | null;
  readonly canEdit: boolean;
  readonly onOpenMemberSession?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const settings = useEnvironmentSettings(props.environmentId);
  const managedPolicy = useManagedPolicy(props.environmentId);
  const boundProjectId = roomProjectBinding(props.room) === "project" ? props.room.projectId : null;
  const boundProjectWorkspaceRoot =
    boundProjectId === null
      ? undefined
      : snapshot?.projects.find((project) => project.id === boundProjectId)?.workspaceRoot;
  const rawModelProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const modelProviders = withWorkspaceProviderModels(rawModelProviders, boundProjectWorkspaceRoot);
  const canUpdate = useAtomValue(
    roomEnvironment.updateMemberInstance.permissionAtom(props.environmentId),
  );
  const canUpgrade = useAtomValue(
    roomEnvironment.upgradeMemberInstance.permissionAtom(props.environmentId),
  );
  const canRotate = useAtomValue(
    roomContextEnvironment.rotateMemberSession.permissionAtom(props.environmentId),
  );
  const updateInstance = useAtomCommand(roomEnvironment.updateMemberInstance, {
    reportFailure: false,
  });
  const rotateMemberSession = useAtomCommand(roomContextEnvironment.rotateMemberSession, {
    reportFailure: false,
  });
  const [draftState, setDraftState] = useState<{
    readonly key: string;
    readonly draft: MemberDraft;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const memberScope = `${props.environmentId}:${props.roomId}:${props.member.memberId}`;
  const [upgradeOpenFor, setUpgradeOpenFor] = useState<string | null>(null);
  const upgradeOpen = upgradeOpenFor === memberScope;
  const setUpgradeOpen = (open: boolean) => setUpgradeOpenFor(open ? memberScope : null);

  const modelChoices = botModelChoices(modelProviders, settings, {
    projectId: boundProjectId,
    includeProjectEnabledInstances: true,
  });
  const saved = draftFromMember(props.member, boundProjectId, modelChoices);
  const baselineKey = `${props.member.instanceId}:${JSON.stringify(props.member.overrides ?? {})}:${JSON.stringify(props.member.folderAccess ?? null)}:${boundProjectId ?? ""}`;
  const draft = draftState?.key === baselineKey ? draftState.draft : saved;
  const baselineModel =
    props.member.baselineDefaultModel ??
    props.member.defaultModel ??
    props.template?.spec.defaultModel ??
    null;
  const savedModelOverride =
    props.member.overrides?.defaultModel?.mode === "override"
      ? props.member.overrides.defaultModel.value
      : null;
  const baselineRuntimeModeLimit =
    props.member.baselineRuntimeModeLimit ??
    props.template?.spec.runtimeModeLimit ??
    "approval-required";
  const rawRuntimeModeLimit =
    draft.runtimeModeLimit === "inherit" ? baselineRuntimeModeLimit : draft.runtimeModeLimit;
  const roomRuntimeModeCeiling = props.room.runtimeModeCeiling ?? "approval-required";
  const managedRuntimeModeCeiling = managedPolicy?.limits?.maxRuntimeMode;
  const hostThreadRuntimeMode = props.room.hostThreadRuntimeMode;
  const roomMounts = roomMountedFolders(props.room);
  const effectiveFolders =
    boundProjectId === null
      ? effectiveInstanceFolders(roomMounts, draft.folderAccess)
      : effectiveInstanceFoldersForBoundProject(roomMounts, draft.folderAccess, boundProjectId);
  const boundFolderAccess =
    boundProjectId === null
      ? undefined
      : effectiveFolders.find((folder) => folder.projectId === boundProjectId)?.access;
  const elevatedThreadAllowed =
    props.room.isZeroFolder !== true &&
    (boundProjectId === null
      ? effectiveFolders.some((folder) => folder.access === "read-write")
      : boundFolderAccess === "read-write");
  const runtimeModeCaps = [
    { key: "room" as const, ceiling: roomRuntimeModeCeiling },
    ...(managedRuntimeModeCeiling === undefined
      ? []
      : [{ key: "policy" as const, ceiling: managedRuntimeModeCeiling }]),
    ...(hostThreadRuntimeMode === undefined
      ? []
      : [{ key: "host" as const, ceiling: hostThreadRuntimeMode }]),
  ];
  let effectiveRuntimeModeLimit = rawRuntimeModeLimit;
  for (const cap of runtimeModeCaps) {
    if (isRuntimeModeAbove(effectiveRuntimeModeLimit, cap.ceiling)) {
      effectiveRuntimeModeLimit = cap.ceiling;
    }
  }
  const limitedByFolderOrScratch =
    !elevatedThreadAllowed && isRuntimeModeAbove(effectiveRuntimeModeLimit, "approval-required");
  if (limitedByFolderOrScratch) {
    effectiveRuntimeModeLimit = "approval-required";
  }
  const limitingRuntimeModeCap =
    runtimeModeCaps.find(
      (cap) =>
        isRuntimeModeAbove(rawRuntimeModeLimit, cap.ceiling) &&
        cap.ceiling === effectiveRuntimeModeLimit,
    ) ?? null;
  const showRoomCeilingLimit = limitingRuntimeModeCap?.key === "room";
  const showManagedPolicyLimit = limitingRuntimeModeCap?.key === "policy";
  const showHostThreadLimit = limitingRuntimeModeCap?.key === "host";
  const managedPolicyLimitMessage = showManagedPolicyLimit
    ? runtimeModeDenial(managedPolicy, rawRuntimeModeLimit, m)
    : undefined;
  const effectiveRuntimeModeLabel = m(runtimeModeConfig[effectiveRuntimeModeLimit].label);
  const effectiveSelection =
    modelSelectionForDraft(draft.defaultModelKey, modelChoices, savedModelOverride) ??
    baselineModel;
  const effectiveModelLabel =
    effectiveSelection === null
      ? null
      : formatModelSelectionLabel(effectiveSelection, modelProviders, settings);
  const savedModelChoice =
    draft.defaultModelKey === "inherit"
      ? null
      : (modelChoices.find((choice) => choice.key === draft.defaultModelKey) ?? null);
  const baselineModelLabel =
    baselineModel === null
      ? null
      : formatModelSelectionLabel(baselineModel, modelProviders, settings);
  const overrideUnavailableLabel =
    draft.defaultModelKey !== "inherit" && savedModelChoice === null && savedModelOverride !== null
      ? `${formatModelSelectionLabel(savedModelOverride, modelProviders, settings)} (${m(msg("Currently unavailable"))})`
      : null;
  const inheritModelLabel =
    baselineModelLabel === null
      ? m(msg("Template default"))
      : `${m(msg("Template default"))} · ${baselineModelLabel}`;
  const selectedModelLabel =
    draft.defaultModelKey === "inherit"
      ? inheritModelLabel
      : (savedModelChoice?.label ?? overrideUnavailableLabel ?? inheritModelLabel);
  const dirty =
    draft.runtimeModeLimit !== saved.runtimeModeLimit ||
    draft.allowMcp !== saved.allowMcp ||
    draft.defaultModelKey !== saved.defaultModelKey ||
    JSON.stringify(draft.folderAccess) !== JSON.stringify(saved.folderAccess);
  const projectTitles = new Map(
    (snapshot?.projects ?? []).map((project) => [project.id, project.title]),
  );
  const mounts: ReadonlyArray<MemberFolderMountOption> = roomMountedFolders(props.room).map(
    (mount) => ({
      ...mount,
      title: projectTitles.get(mount.projectId) ?? m(msg("Unavailable folder")),
    }),
  );
  const pinnedVersion = props.member.pinnedVersion;
  const upgradeAvailable =
    (props.member.sourceBotId ?? null) === null &&
    pinnedVersion !== undefined &&
    props.template !== null &&
    props.template.status === "active" &&
    props.template.headVersion > pinnedVersion;

  const updateDraft = (patch: Partial<MemberDraft>) => {
    setDraftState({ key: baselineKey, draft: { ...draft, ...patch } });
  };

  const save = async () => {
    if (!props.canEdit || !canUpdate || busy || !dirty) return;
    setBusy(true);
    setError(null);
    const base = props.member.overrides ?? {};
    const {
      runtimeModeLimit: _ignoredRuntimeModeLimit,
      allowMcp: _ignoredAllowMcp,
      defaultModel: _ignoredDefaultModel,
      ...rest
    } = base;
    const nextDefaultModel =
      draft.defaultModelKey === "inherit"
        ? base.defaultModel === undefined
          ? undefined
          : { mode: "inherit" as const }
        : (() => {
            const selection = modelSelectionForDraft(
              draft.defaultModelKey,
              modelChoices,
              savedModelOverride,
            );
            return selection === null ? undefined : { mode: "override" as const, value: selection };
          })();
    const overrides: RoomMemberOverrides = {
      ...rest,
      ...(nextDefaultModel === undefined ? {} : { defaultModel: nextDefaultModel }),
      ...(draft.runtimeModeLimit === "inherit"
        ? {}
        : { runtimeModeLimit: { mode: "override" as const, value: draft.runtimeModeLimit } }),
      ...(draft.allowMcp === "inherit"
        ? {}
        : { allowMcp: { mode: "override" as const, value: draft.allowMcp } }),
    };
    const result = await updateInstance({
      environmentId: props.environmentId,
      input: {
        roomId: props.roomId,
        instanceId: props.member.instanceId,
        folderAccess: normalizeFolderAccess(draft.folderAccess, boundProjectId),
        overrides,
      },
    });
    setBusy(false);
    setError(roomCommandFailure(result));
    if (result._tag === "Success") setDraftState(null);
  };

  const rotate = async () => {
    if (!props.canEdit || !canRotate || rotateBusy) return;
    setRotateBusy(true);
    setRotateError(null);
    const result = await rotateMemberSession({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, memberId: props.member.memberId },
    });
    setRotateBusy(false);
    setRotateError(roomCommandFailure(result));
  };

  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="truncate font-medium">{props.member.name}</span>
        {pinnedVersion !== undefined ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
            {`v${pinnedVersion}`}
          </span>
        ) : null}
        {upgradeAvailable ? (
          <>
            <span className="shrink-0 rounded-full bg-info/10 px-1.5 py-0.5 text-3xs text-info-foreground">
              {m(msg`Update available (v${{ version: props.template?.headVersion }})`)}
            </span>
            <Button
              type="button"
              size="compact"
              variant="outline"
              disabled={!props.canEdit || !canUpgrade || busy}
              onClick={() => setUpgradeOpen(true)}
            >
              <T>Upgrade</T>
            </Button>
          </>
        ) : null}
        {props.onOpenMemberSession ? (
          <Button type="button" size="compact" variant="ghost" onClick={props.onOpenMemberSession}>
            <T>Open member session</T>
          </Button>
        ) : null}
      </div>
      {effectiveModelLabel === null ? null : (
        <p className="text-muted-foreground text-xs" data-member-model-summary>
          {effectiveModelLabel}
        </p>
      )}
      <Select
        value={draft.defaultModelKey}
        disabled={!props.canEdit || !canUpdate || busy}
        onValueChange={(value) => {
          if (typeof value === "string") updateDraft({ defaultModelKey: value });
        }}
      >
        <SelectTrigger aria-label={m(msg("Default model"))}>
          <SelectValue>{selectedModelLabel}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="inherit">{inheritModelLabel}</SelectItem>
          {overrideUnavailableLabel === null || savedModelChoice !== null ? null : (
            <SelectItem value={draft.defaultModelKey}>{overrideUnavailableLabel}</SelectItem>
          )}
          {modelChoices.map((choice) => (
            <SelectItem key={choice.key} value={choice.key}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Select
        value={draft.runtimeModeLimit}
        disabled={!props.canEdit || !canUpdate || busy}
        onValueChange={(value) => {
          if (value === "inherit" || isRuntimeMode(value)) {
            updateDraft({ runtimeModeLimit: value === "inherit" ? "inherit" : value });
          }
        }}
      >
        <SelectTrigger aria-label={m(msg("Runtime mode limit"))}>
          <SelectValue>
            {draft.runtimeModeLimit === "inherit"
              ? m(msg("Template default"))
              : m(runtimeModeConfig[draft.runtimeModeLimit].label)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="inherit">
            <T>Template default</T>
          </SelectItem>
          {runtimeModeOptions.map((mode) => (
            <SelectItem key={mode} value={mode}>
              {m(runtimeModeConfig[mode].label)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <p className="text-muted-foreground text-xs" data-member-effective-runtime-mode>
        {m(msg`Effective permission: ${{ mode: effectiveRuntimeModeLabel }}`)}
      </p>
      {showRoomCeilingLimit ? (
        <p role="status" className="text-xs text-info-foreground" data-member-runtime-mode-ceiling>
          {m(
            msg`Limited by the room permission ceiling to ${{ mode: effectiveRuntimeModeLabel }}.`,
          )}
        </p>
      ) : null}
      {managedPolicyLimitMessage === undefined ? null : (
        <p role="status" className="text-xs text-info-foreground" data-member-runtime-mode-policy>
          {managedPolicyLimitMessage}
        </p>
      )}
      {showHostThreadLimit ? (
        <p role="status" className="text-xs text-info-foreground" data-member-runtime-mode-host>
          {m(
            msg`Limited by the host thread's runtime mode to ${{ mode: effectiveRuntimeModeLabel }}.`,
          )}
        </p>
      ) : null}
      {limitedByFolderOrScratch ? (
        <p
          role="status"
          className="text-xs text-info-foreground"
          data-member-runtime-mode-folder-limit
        >
          {m(msg("Read-only folders and scratch threads stay at Supervised."))}
        </p>
      ) : null}
      <Select
        value={draft.allowMcp === "inherit" ? "inherit" : draft.allowMcp ? "allowed" : "blocked"}
        disabled={!props.canEdit || !canUpdate || busy}
        onValueChange={(value) => {
          if (value === "inherit") updateDraft({ allowMcp: "inherit" });
          else if (value === "allowed") updateDraft({ allowMcp: true });
          else if (value === "blocked") updateDraft({ allowMcp: false });
        }}
      >
        <SelectTrigger aria-label={m(msg("Allow MCP tools"))}>
          <SelectValue>
            {draft.allowMcp === "inherit"
              ? m(msg("Template default"))
              : draft.allowMcp
                ? m(msg("Allowed"))
                : m(msg("Blocked"))}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="inherit">
            <T>Template default</T>
          </SelectItem>
          <SelectItem value="allowed">
            <T>Allowed</T>
          </SelectItem>
          <SelectItem value="blocked">
            <T>Blocked</T>
          </SelectItem>
        </SelectPopup>
      </Select>
      <MemberFolderAccessFields
        mounts={mounts}
        value={draft.folderAccess}
        boundProjectId={boundProjectId}
        onChange={(next) =>
          updateDraft({ folderAccess: normalizeFolderAccess(next, boundProjectId) })
        }
        disabled={!props.canEdit || !canUpdate || busy}
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          disabled={!props.canEdit || !canRotate || rotateBusy}
          onClick={() => void rotate()}
        >
          {rotateBusy ? <T>Rotating…</T> : <T>Rotate session</T>}
        </Button>
        <Button
          type="button"
          disabled={!props.canEdit || !canUpdate || busy || !dirty}
          onClick={() => void save()}
        >
          <T>Save</T>
        </Button>
        {props.onRemove ? (
          <Button
            type="button"
            variant="destructive-outline"
            disabled={!props.canEdit || busy}
            onClick={props.onRemove}
          >
            <T>Remove member</T>
          </Button>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {rotateError !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {rotateError}
        </p>
      ) : null}
      {upgradeOpen && upgradeAvailable && props.template !== null && pinnedVersion !== undefined ? (
        <MemberUpgradeDialog
          environmentId={props.environmentId}
          roomId={props.roomId}
          instanceId={props.member.instanceId}
          memberName={props.member.name}
          pinnedVersion={pinnedVersion}
          template={props.template}
          workspaceRoot={boundProjectWorkspaceRoot}
          open={upgradeOpen}
          onOpenChange={setUpgradeOpen}
          canUpgrade={props.canEdit && canUpgrade}
        />
      ) : null}
    </section>
  );
}
