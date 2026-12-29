// 职责：房间编排配置节：查看并编辑 router / group_engine 策略与 group_engine 参数。
// 边界：只调用 rooms.updateOrchestration；权限由 permissionAtom 门控。
import {
  isCertifiedIsolatedModeratorDriver,
  roomProjectBinding,
  type EnvironmentId,
  type Room,
  type RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
  type RoomReplyPolicy,
  type RuntimeMode,
} from "@n9tools/contracts";
import { roomOrchestration, type RoomInstanceMember } from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { cn } from "../../lib/utils";
import {
  runtimeModeConfig,
  runtimeModeDenial,
  runtimeModeOptions,
} from "../chat/runtimeModeConfig";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { useAtomCommand } from "../../state/use-atom-command";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";

interface OrchestrationPolicyDraft {
  readonly mode: "router" | "group_engine";
  readonly replyPolicy: RoomReplyPolicy;
  readonly handoffLimit: string;
  readonly allowHandoffWithinCeiling: boolean;
  readonly engineMode: "free_form" | "moderated" | "round_robin";
  readonly moderatorInstanceId: RoomMemberInstanceId | null;
  readonly maxTurnsPerRound: string;
}

function policyDraftFromRoom(
  room: Pick<Room, "id" | "replyPolicy" | "handoffLimit" | "orchestration">,
): OrchestrationPolicyDraft {
  const policy = roomOrchestration(room);
  return policy.mode === "router"
    ? {
        mode: "router",
        replyPolicy: policy.replyPolicy,
        handoffLimit: String(policy.handoffLimit),
        allowHandoffWithinCeiling: policy.allowHandoffWithinCeiling ?? true,
        engineMode: "free_form",
        moderatorInstanceId: null,
        maxTurnsPerRound: "4",
      }
    : {
        mode: "group_engine",
        replyPolicy: room.replyPolicy,
        handoffLimit: String(room.handoffLimit),
        allowHandoffWithinCeiling: true,
        engineMode: policy.engineMode,
        moderatorInstanceId: policy.moderatorInstanceId,
        maxTurnsPerRound: String(policy.maxTurnsPerRound),
      };
}

function samePolicyDraft(left: OrchestrationPolicyDraft, right: OrchestrationPolicyDraft): boolean {
  return (
    left.mode === right.mode &&
    left.replyPolicy === right.replyPolicy &&
    left.handoffLimit === right.handoffLimit &&
    left.allowHandoffWithinCeiling === right.allowHandoffWithinCeiling &&
    left.engineMode === right.engineMode &&
    left.moderatorInstanceId === right.moderatorInstanceId &&
    left.maxTurnsPerRound === right.maxTurnsPerRound
  );
}

function parseInteger(value: string, min: number): number | null {
  if (!/^\d+$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : null;
}

function engineModeLabel(
  mode: OrchestrationPolicyDraft["engineMode"],
  resolve: ReturnType<typeof useMessages>,
): string {
  if (mode === "moderated") return resolve(msg("Moderated"));
  if (mode === "round_robin") return resolve(msg("Round robin"));
  return resolve(msg("Free form"));
}

type RoomOrchestrationTarget = Pick<
  Room,
  "id" | "replyPolicy" | "handoffLimit" | "orchestration" | "runtimeModeCeiling"
> & {
  readonly projectBinding?: Room["projectBinding"] | undefined;
  readonly folders?: Room["folders"] | undefined;
  readonly hostThreadId?: Room["hostThreadId"] | null | undefined;
  readonly hasHostThread?: Room["hasHostThread"] | undefined;
  readonly isZeroFolder?: Room["isZeroFolder"] | undefined;
};

export function RoomOrchestrationSection(props: {
  readonly environmentId: EnvironmentId;
  readonly room: RoomOrchestrationTarget;
  readonly members: ReadonlyArray<RoomInstanceMember>;
  readonly canEdit: boolean;
}) {
  const m = useMessages();
  const managedPolicy = useManagedPolicy(props.environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const isMemberUnsupportedAsModerator = (member: RoomInstanceMember | undefined): boolean => {
    const providerInstanceId =
      member?.defaultModel?.instanceId ?? member?.baselineDefaultModel?.instanceId;
    if (providerInstanceId === undefined) return false;
    const provider = providers.find((candidate) => candidate.instanceId === providerInstanceId);
    return provider !== undefined && !isCertifiedIsolatedModeratorDriver(provider.driver);
  };
  const runtimeModeChoices = runtimeModeOptions.map((mode) => ({
    mode,
    label: m(runtimeModeConfig[mode].label),
    disabledReason: runtimeModeDenial(managedPolicy, mode, m),
  }));
  const updateOrchestration = useAtomCommand(roomEnvironment.updateOrchestration, {
    reportFailure: false,
  });
  const canUpdateOrchestration = useAtomValue(
    roomEnvironment.updateOrchestration.permissionAtom(props.environmentId),
  );
  const legacy = roomProjectBinding(props.room) !== "project";
  const canEdit = props.canEdit && canUpdateOrchestration && !legacy;
  const savedPolicy = policyDraftFromRoom(props.room);
  const savedCeiling = props.room.runtimeModeCeiling ?? "approval-required";
  const policyKey = `${props.room.id}:${JSON.stringify(savedPolicy)}`;
  const [policyDraftState, setPolicyDraftState] = useState<{
    readonly key: string;
    readonly draft: OrchestrationPolicyDraft;
  } | null>(null);
  const [ceilingDraftState, setCeilingDraftState] = useState<{
    readonly roomId: Room["id"];
    readonly value: RuntimeMode;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const policyDraft = policyDraftState?.key === policyKey ? policyDraftState.draft : savedPolicy;
  const runtimeModeCeiling =
    ceilingDraftState?.roomId === props.room.id ? ceilingDraftState.value : savedCeiling;
  const draft = { ...policyDraft, runtimeModeCeiling };
  const dirty = !samePolicyDraft(policyDraft, savedPolicy) || runtimeModeCeiling !== savedCeiling;
  const handoffLimit = parseInteger(draft.handoffLimit, 0);
  const maxTurnsPerRound = parseInteger(draft.maxTurnsPerRound, 1);
  const moderatorMember =
    draft.moderatorInstanceId === null
      ? undefined
      : props.members.find((member) => member.instanceId === draft.moderatorInstanceId);
  const moderatorActive = moderatorMember !== undefined;
  const moderatorRemoved = draft.moderatorInstanceId !== null && !moderatorActive;
  const moderated = draft.mode === "group_engine" && draft.engineMode === "moderated";
  const moderatorUnsupported =
    moderated && moderatorActive && isMemberUnsupportedAsModerator(moderatorMember);
  const valid =
    draft.mode === "router"
      ? handoffLimit !== null
      : maxTurnsPerRound !== null && (!moderated || moderatorActive);

  const updatePolicyDraft = (patch: Partial<OrchestrationPolicyDraft>) => {
    setPolicyDraftState({ key: policyKey, draft: { ...policyDraft, ...patch } });
  };

  const updateCeilingDraft = (value: RuntimeMode) => {
    setCeilingDraftState(value === savedCeiling ? null : { roomId: props.room.id, value });
  };

  const resetDraft = () => {
    setPolicyDraftState(null);
    setCeilingDraftState(null);
  };

  const save = async () => {
    if (!canEdit || busy || !valid) return;
    setBusy(true);
    setError(null);
    const orchestration: RoomOrchestrationPolicy =
      draft.mode === "router"
        ? {
            mode: "router",
            replyPolicy: draft.replyPolicy,
            handoffLimit: handoffLimit ?? 0,
            ...(draft.allowHandoffWithinCeiling ? {} : { allowHandoffWithinCeiling: false }),
          }
        : {
            mode: "group_engine",
            engineMode: draft.engineMode,
            moderatorInstanceId:
              draft.engineMode === "moderated" ? draft.moderatorInstanceId : null,
            maxTurnsPerRound: maxTurnsPerRound ?? 1,
          };
    const result = await updateOrchestration({
      environmentId: props.environmentId,
      input: {
        roomId: props.room.id,
        orchestration,
        ...(runtimeModeCeiling === savedCeiling ? {} : { runtimeModeCeiling }),
      },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    setError(failure);
    if (failure === null) resetDraft();
  };

  return (
    <section
      aria-label={m(msg("Orchestration"))}
      className="flex flex-col gap-2 border-b border-border/60 px-4 py-3"
    >
      <h3 className="font-medium text-sm">
        <T>Orchestration</T>
      </h3>
      <div
        role="group"
        aria-label={m(msg("Quick collaboration presets"))}
        className="grid grid-cols-3 gap-1"
      >
        {(
          [
            { mode: "moderated" as const, label: m(msg("Coordinator-led")) },
            { mode: "free_form" as const, label: m(msg("Free form")) },
            { mode: "round_robin" as const, label: m(msg("Round robin")) },
          ] as const
        ).map((preset) => {
          const active = draft.mode === "group_engine" && draft.engineMode === preset.mode;
          return (
            <button
              key={preset.mode}
              type="button"
              disabled={!canEdit || busy}
              className={cn(
                "cursor-pointer rounded-md border px-2 py-1 text-center text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                active
                  ? "border-primary bg-primary/10 font-medium text-foreground"
                  : "border-border/60 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onClick={() => {
                const defaultMod =
                  draft.moderatorInstanceId !== null &&
                  props.members.some((member) => member.instanceId === draft.moderatorInstanceId)
                    ? draft.moderatorInstanceId
                    : ((
                        props.members.find((member) => !isMemberUnsupportedAsModerator(member)) ??
                        props.members[0]
                      )?.instanceId ?? null);
                updatePolicyDraft({
                  mode: "group_engine",
                  engineMode: preset.mode,
                  moderatorInstanceId: preset.mode === "moderated" ? defaultMod : null,
                });
              }}
            >
              {preset.label}
            </button>
          );
        })}
      </div>
      {legacy ? (
        <p className="text-xs text-muted-foreground" role="status">
          <T>This room is not bound to a project yet. Bind it to a project before continuing.</T>
        </p>
      ) : null}
      <Select
        value={draft.mode}
        disabled={!canEdit || busy}
        onValueChange={(value) => {
          if (value === "router" || value === "group_engine") updatePolicyDraft({ mode: value });
        }}
      >
        <SelectTrigger aria-label={m(msg("Orchestration mode"))}>
          <SelectValue>
            {draft.mode === "router" ? m(msg("Router")) : m(msg("Group engine"))}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="router">
            <T>Router</T>
          </SelectItem>
          <SelectItem value="group_engine">
            <T>Group engine</T>
          </SelectItem>
        </SelectPopup>
      </Select>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Room permission ceiling</T>
        </span>
        <Select
          value={draft.runtimeModeCeiling}
          disabled={!canEdit || busy}
          onValueChange={(value) => {
            if (
              value === "approval-required" ||
              value === "auto-accept-edits" ||
              value === "auto" ||
              value === "full-access"
            ) {
              updateCeilingDraft(value);
            }
          }}
        >
          <SelectTrigger aria-label={m(msg("Room permission ceiling"))}>
            <SelectValue>{m(runtimeModeConfig[draft.runtimeModeCeiling].label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {runtimeModeChoices.map((choice) => (
              <SelectItem
                key={choice.mode}
                value={choice.mode}
                disabled={choice.disabledReason !== undefined}
              >
                <span className="flex min-w-0 flex-col">
                  <span>{choice.label}</span>
                  {choice.disabledReason === undefined ? null : (
                    <span className="text-muted-foreground text-xs">{choice.disabledReason}</span>
                  )}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
      {draft.mode === "router" ? (
        <>
          <Select
            value={draft.replyPolicy}
            disabled={!canEdit || busy}
            onValueChange={(value) => {
              if (value === "mentions" || value === "all")
                updatePolicyDraft({ replyPolicy: value });
            }}
          >
            <SelectTrigger aria-label={m(msg("Who replies"))}>
              <SelectValue>
                {draft.replyPolicy === "mentions"
                  ? m(msg("Only @-mentioned bots"))
                  : m(msg("Every bot member"))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="mentions">
                <T>Only @-mentioned bots</T>
              </SelectItem>
              <SelectItem value="all">
                <T>Every bot member</T>
              </SelectItem>
            </SelectPopup>
          </Select>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Handoff limit</T>
            </span>
            <Input
              type="number"
              min={0}
              disabled={!canEdit || busy}
              value={draft.handoffLimit}
              onChange={(event) => updatePolicyDraft({ handoffLimit: event.currentTarget.value })}
            />
          </label>
          <label className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">
              <T>Allow same-ceiling handoffs without confirmation</T>
            </span>
            <input
              type="checkbox"
              aria-label={m(msg("Allow same-ceiling handoffs without confirmation"))}
              className="size-4 shrink-0 cursor-pointer accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              checked={draft.allowHandoffWithinCeiling}
              disabled={!canEdit || busy}
              onChange={(event) =>
                updatePolicyDraft({ allowHandoffWithinCeiling: event.currentTarget.checked })
              }
            />
          </label>
        </>
      ) : (
        <>
          <Select
            value={draft.engineMode}
            disabled={!canEdit || busy}
            onValueChange={(value) => {
              if (value === "free_form" || value === "moderated" || value === "round_robin") {
                updatePolicyDraft({
                  engineMode: value,
                  ...(value === "moderated" ? {} : { moderatorInstanceId: null }),
                });
              }
            }}
          >
            <SelectTrigger aria-label={m(msg("Engine mode"))}>
              <SelectValue>{engineModeLabel(draft.engineMode, m)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="free_form">
                <T>Free form</T>
              </SelectItem>
              <SelectItem value="moderated">
                <T>Moderated</T>
              </SelectItem>
              <SelectItem value="round_robin">
                <T>Round robin</T>
              </SelectItem>
            </SelectPopup>
          </Select>
          <Select
            value={moderatorActive ? (draft.moderatorInstanceId ?? "") : ""}
            disabled={!canEdit || busy}
            onValueChange={(value) => {
              updatePolicyDraft({
                moderatorInstanceId:
                  typeof value === "string" && value.length > 0
                    ? (value as RoomInstanceMember["instanceId"])
                    : null,
              });
            }}
          >
            <SelectTrigger aria-label={m(msg("Moderator"))}>
              <SelectValue>
                {moderatorActive
                  ? (props.members.find((member) => member.instanceId === draft.moderatorInstanceId)
                      ?.name ?? m(msg("None")))
                  : moderatorRemoved
                    ? m(msg("Removed member"))
                    : m(msg("None"))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">
                <T>None</T>
              </SelectItem>
              {props.members.map((member) => (
                <SelectItem key={member.instanceId} value={member.instanceId}>
                  {member.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {moderated && !moderatorActive ? (
            <p role="alert" className="text-xs text-destructive">
              {moderatorRemoved ? (
                <T>The chosen moderator was removed from this room. Pick an active member.</T>
              ) : (
                <T>Pick an active room member as moderator.</T>
              )}
            </p>
          ) : moderatorUnsupported ? (
            <p role="status" className="text-xs text-muted-foreground">
              <T>
                This member's provider does not support isolated Coordinator-led mode. Choose a
                Claude or Codex member as moderator, or switch to Free form or Round robin.
              </T>
            </p>
          ) : null}
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Max turns per round</T>
            </span>
            <Input
              type="number"
              min={1}
              disabled={!canEdit || busy}
              value={draft.maxTurnsPerRound}
              onChange={(event) =>
                updatePolicyDraft({ maxTurnsPerRound: event.currentTarget.value })
              }
            />
          </label>
        </>
      )}
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          size="compact"
          variant="ghost"
          disabled={!dirty || busy}
          onClick={resetDraft}
        >
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          size="compact"
          disabled={!canEdit || !dirty || !valid || busy}
          onClick={() => void save()}
        >
          <T>Save orchestration</T>
        </Button>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
