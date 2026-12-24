// 职责：成员实例手动三方升级对话框：调用 rooms.previewMemberUpgrade 展示逐字段 diff 与冲突裁决。
// 边界：只读预览与升级命令；不直接写房间状态。
import type {
  BotTemplate,
  BotTemplateVersionNumber,
  EnvironmentId,
  ModelSelection,
  RoomId,
  RoomMemberInstanceId,
  RoomMemberUpgradeField,
  RoomMemberUpgradePreview,
  RoomMemberUpgradeResolution,
  RoomMemberUpgradeResolutionChoice,
} from "@n9tools/contracts";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { formatModelSelectionLabel } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { formatUpgradeFieldValue, roomMemberUpgradeFieldValue } from "./memberInstance.logic";
import { botTemplateEnvironment, roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const FIELD_LABELS = {
  persona: msg("Persona"),
  defaultModel: msg("Default model"),
  runtimeModeLimit: msg("Runtime mode limit"),
  avatar: msg("Avatar"),
  systemPrompt: msg("System prompt"),
  specialty: msg("Specialty"),
  allowMcp: msg("Allow MCP tools"),
  allowedTools: msg("Allowed tools"),
} as const;

interface UpgradeState {
  readonly preview: RoomMemberUpgradePreview | null;
  readonly resolutions: Partial<Record<RoomMemberUpgradeField, RoomMemberUpgradeResolutionChoice>>;
  readonly loading: boolean;
  readonly applying: boolean;
  readonly error: string | null;
}

const EMPTY_STATE: UpgradeState = {
  preview: null,
  resolutions: {},
  loading: true,
  applying: false,
  error: null,
};

export function MemberUpgradeDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly instanceId: RoomMemberInstanceId;
  readonly memberName: string;
  readonly pinnedVersion: BotTemplateVersionNumber;
  readonly template: BotTemplate;
  readonly workspaceRoot?: string | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly canUpgrade: boolean;
}) {
  const m = useMessages();
  const settings = useEnvironmentSettings(props.environmentId);
  const rawModelProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const modelProviders = withWorkspaceProviderModels(rawModelProviders, props.workspaceRoot);
  const formatFieldValue = (field: RoomMemberUpgradeField, value: unknown): string => {
    if (
      field === "defaultModel" &&
      typeof value === "object" &&
      value !== null &&
      typeof (value as { readonly model?: unknown }).model === "string" &&
      typeof (value as { readonly instanceId?: unknown }).instanceId === "string"
    ) {
      return formatModelSelectionLabel(value as ModelSelection, modelProviders, settings);
    }
    return formatUpgradeFieldValue(value);
  };
  const scopeKey = `${props.open ? "open" : "closed"}:${props.environmentId}:${props.roomId}:${props.instanceId}:${props.template.headVersion}:${props.pinnedVersion}`;
  const [stored, setStored] = useState<{
    readonly key: string;
    readonly state: UpgradeState;
  }>(() => ({ key: "", state: EMPTY_STATE }));
  const [previousOpen, setPreviousOpen] = useState(props.open);
  if (previousOpen !== props.open) {
    setPreviousOpen(props.open);
    if (props.open) setStored({ key: "", state: EMPTY_STATE });
  }
  const current = stored.key === scopeKey ? stored.state : EMPTY_STATE;
  const { preview, resolutions, loading, applying, error } = current;
  const runPreview = useAtomCommand(roomEnvironment.previewMemberUpgrade, {
    reportFailure: false,
  });
  const applyUpgrade = useAtomCommand(roomEnvironment.upgradeMemberInstance, {
    reportFailure: false,
  });
  const pinnedVersionSpec = useEnvironmentQuery(
    props.open
      ? botTemplateEnvironment.getVersion({
          environmentId: props.environmentId,
          input: { templateId: props.template.templateId, version: props.pinnedVersion },
        })
      : null,
  );

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- loads the upgrade preview from the server when the dialog opens
  useEffect(() => {
    if (!props.open) return;
    let cancelled = false;
    const key = `${props.open ? "open" : "closed"}:${props.environmentId}:${props.roomId}:${props.instanceId}:${props.template.headVersion}:${props.pinnedVersion}`;
    void runPreview({
      environmentId: props.environmentId,
      input: {
        roomId: props.roomId,
        instanceId: props.instanceId,
        targetVersion: props.template.headVersion,
      },
    }).then((result) => {
      if (cancelled) return;
      const failure = roomCommandFailure(result);
      setStored((existing) => {
        const base = existing.key === key ? existing.state : EMPTY_STATE;
        return failure !== null
          ? { key, state: { ...base, loading: false, error: failure } }
          : result._tag === "Success"
            ? { key, state: { ...base, loading: false, preview: result.value, error: null } }
            : { key, state: { ...base, loading: false } };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    props.open,
    props.environmentId,
    props.roomId,
    props.instanceId,
    props.template.headVersion,
    props.pinnedVersion,
    runPreview,
  ]);

  const targetVersion = props.template.headVersion;
  const unresolved =
    preview === null
      ? 0
      : preview.conflicts.filter((conflict) => resolutions[conflict.field] === undefined).length;

  const apply = async () => {
    if (!props.canUpgrade || preview === null || unresolved > 0 || applying) return;
    const key = scopeKey;
    setStored((existing) =>
      existing.key === key
        ? { key, state: { ...existing.state, applying: true, error: null } }
        : { key, state: { ...EMPTY_STATE, applying: true, error: null } },
    );
    const payload: ReadonlyArray<RoomMemberUpgradeResolution> = preview.conflicts.map(
      (conflict) => ({
        field: conflict.field,
        choice: resolutions[conflict.field] ?? "keep_local",
      }),
    );
    const result = await applyUpgrade({
      environmentId: props.environmentId,
      input: {
        roomId: props.roomId,
        instanceId: props.instanceId,
        targetVersion,
        expectedPinnedVersion: props.pinnedVersion,
        ...(payload.length === 0 ? {} : { resolutions: payload }),
      },
    });
    const failure = roomCommandFailure(result);
    setStored((existing) =>
      existing.key === key
        ? { key, state: { ...existing.state, applying: false, error: failure } }
        : existing,
    );
    if (failure !== null) return;
    props.onOpenChange(false);
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && applying) return;
        props.onOpenChange(open);
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form className="flex min-h-0 flex-col" onSubmit={(event) => event.preventDefault()}>
          <DialogHeader>
            <DialogTitle>
              <T>Upgrade member</T>
            </DialogTitle>
            <DialogDescription>
              <T>Review the three-way diff for this member instance against its pinned version.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <p className="text-sm text-muted-foreground">
              {m(
                msg`${{ name: props.memberName }} is pinned to v${{ version: props.pinnedVersion }}.`,
              )}
            </p>
            <p className="text-sm text-muted-foreground">
              {m(msg`Template head version: v${{ version: props.template.headVersion }}`)}
            </p>
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            {loading ? (
              <p role="status" className="text-xs text-muted-foreground">
                <T>Loading the upgrade preview…</T>
              </p>
            ) : preview === null ? null : (
              <div className="flex flex-col gap-2">
                {preview.changedFields.map((field) => {
                  const conflict = preview.conflicts.find((entry) => entry.field === field) ?? null;
                  const baseline =
                    conflict?.baselineValue ??
                    roomMemberUpgradeFieldValue(pinnedVersionSpec.data?.spec, field);
                  const target =
                    conflict?.targetValue ??
                    roomMemberUpgradeFieldValue(props.template.spec, field);
                  return (
                    <div
                      key={field}
                      data-upgrade-field={field}
                      className="flex flex-col gap-1 rounded-md border border-border/60 p-2"
                    >
                      <p className="font-medium text-sm">{m(FIELD_LABELS[field])}</p>
                      <p className="text-xs text-muted-foreground">
                        {`${formatFieldValue(field, baseline)} → ${formatFieldValue(field, target)}`}
                      </p>
                      {conflict === null ? null : (
                        <>
                          <p className="text-xs text-muted-foreground">
                            {m(
                              msg`Local override: ${{ value: formatFieldValue(field, conflict.localOverrideValue) }}`,
                            )}
                          </p>
                          <div role="radiogroup" aria-label={m(msg("Conflict resolution"))}>
                            <label className="flex cursor-pointer items-center gap-2 text-xs">
                              <input
                                type="radio"
                                name={`upgrade-resolution-${field}`}
                                checked={resolutions[field] === "keep_local"}
                                disabled={applying}
                                onChange={() =>
                                  setStored((existing) =>
                                    existing.key === scopeKey
                                      ? {
                                          key: scopeKey,
                                          state: {
                                            ...existing.state,
                                            resolutions: {
                                              ...existing.state.resolutions,
                                              [field]: "keep_local",
                                            },
                                          },
                                        }
                                      : existing,
                                  )
                                }
                              />
                              <T>Keep local override</T>
                            </label>
                            <label className="flex cursor-pointer items-center gap-2 text-xs">
                              <input
                                type="radio"
                                name={`upgrade-resolution-${field}`}
                                checked={resolutions[field] === "take_template"}
                                disabled={applying}
                                onChange={() =>
                                  setStored((existing) =>
                                    existing.key === scopeKey
                                      ? {
                                          key: scopeKey,
                                          state: {
                                            ...existing.state,
                                            resolutions: {
                                              ...existing.state.resolutions,
                                              [field]: "take_template",
                                            },
                                          },
                                        }
                                      : existing,
                                  )
                                }
                              />
                              <T>Take template</T>
                            </label>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
                {preview.willClampThreads ? (
                  <p role="alert" className="text-xs text-warning-foreground">
                    <T>
                      Applying this upgrade will clamp active threads to a narrower runtime mode.
                    </T>
                  </p>
                ) : null}
                {preview.willRevokeMcp ? (
                  <p role="alert" className="text-xs text-destructive">
                    <T>Applying this upgrade will revoke MCP access for this member.</T>
                  </p>
                ) : null}
              </div>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={applying}
              onClick={() => props.onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              disabled={applying || !props.canUpgrade || preview === null || unresolved > 0}
              onClick={() => void apply()}
            >
              <T>Apply upgrade</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
