// 职责：房间成员的实例级配置编辑器：展示 pinnedVersion 与模板新版本，编辑运行模式上限、MCP 开关与目录授权子集。
// 边界：只调用 rooms.updateMemberInstance / rooms.rotateMemberSession；不修改模板本身。
import {
  memberFolderAccessIncludesProject,
  roomProjectBinding,
  type BotTemplate,
  type EnvironmentId,
  type MemberFolderAccess,
  type ProjectId,
  type Room,
  type RoomId,
  type RoomMemberOverrides,
  type RuntimeMode,
} from "@n9tools/contracts";
import { roomMountedFolders, type RoomInstanceMember } from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { MemberFolderAccessFields, type MemberFolderMountOption } from "./MemberFolderAccessFields";
import { MemberUpgradeDialog } from "./MemberUpgradeDialog";
import { roomEnvironment } from "./roomAtoms";
import { roomContextEnvironment } from "./roomContextAtoms";
import { roomCommandFailure } from "./roomCommandResult";

interface MemberDraft {
  readonly runtimeModeLimit: RuntimeMode | "inherit";
  readonly allowMcp: boolean | "inherit";
  readonly folderAccess: MemberFolderAccess;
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

function draftFromMember(
  member: RoomInstanceMember,
  boundProjectId: ProjectId | null,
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
  };
}

function isRuntimeMode(value: unknown): value is RuntimeMode {
  return runtimeModeOptions.includes(value as RuntimeMode);
}

export function MemberInstanceEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder"> & {
    readonly projectBinding?: Room["projectBinding"];
  };
  readonly member: RoomInstanceMember;
  readonly template: BotTemplate | null;
  readonly canEdit: boolean;
  readonly onOpenMemberSession?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const m = useMessages();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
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

  const boundProjectId = roomProjectBinding(props.room) === "project" ? props.room.projectId : null;
  const saved = draftFromMember(props.member, boundProjectId);
  const baselineKey = `${props.member.instanceId}:${JSON.stringify(props.member.overrides ?? {})}:${JSON.stringify(props.member.folderAccess ?? null)}:${boundProjectId ?? ""}`;
  const draft = draftState?.key === baselineKey ? draftState.draft : saved;
  const dirty =
    draft.runtimeModeLimit !== saved.runtimeModeLimit ||
    draft.allowMcp !== saved.allowMcp ||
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
      ...rest
    } = base;
    const overrides: RoomMemberOverrides = {
      ...rest,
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
          open={upgradeOpen}
          onOpenChange={setUpgradeOpen}
          canUpgrade={props.canEdit && canUpgrade}
        />
      ) : null}
    </section>
  );
}
