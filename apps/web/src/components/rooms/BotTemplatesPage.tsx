// 职责：独立 Bot Templates 管理页：模板列表（含软删过滤/展示）、新建/编辑、版本历史、克隆、软删恢复、导入导出。
// 边界：只管理可复用模板定义，不操作 Room 成员实例，也不引导旧全局目录。
import {
  EnvironmentId,
  type EnvironmentId as EnvironmentIdType,
  type BotTemplate,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { requestConfirmDialog } from "../../confirmDialog";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { formatModelSelectionLabel } from "../../providerInstances";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { BotTemplateEditorDialog } from "./BotTemplateEditorDialog";
import {
  BotTemplateCloneDialog,
  BotTemplateExportDialog,
  BotTemplateImportDialog,
  BotTemplateRestoreDialog,
  BotTemplateVersionsDialog,
} from "./BotTemplateDialogs";
import { botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { SidebarInset } from "../ui/sidebar";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";

export interface BotTemplatesSearch {
  readonly env?: string | undefined;
  readonly new?: string | undefined;
}

type DialogState =
  | {
      readonly kind: "edit";
      readonly environmentId: EnvironmentIdType;
      readonly templateId: string | null;
    }
  | {
      readonly kind: "versions" | "clone" | "restore" | "export";
      readonly environmentId: EnvironmentIdType;
      readonly templateId: string;
    }
  | { readonly kind: "import"; readonly environmentId: EnvironmentIdType };

export function BotTemplatesPage() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const search = useSearch({ from: "/_chat/bot-templates" });
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [showDeleted, setShowDeleted] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const autoOpenedRef = useRef(false);
  const removeTemplateCommand = useAtomCommand(botTemplateEnvironment.remove, {
    reportFailure: false,
  });

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const environmentId: EnvironmentIdType | null =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);

  const listQuery = useEnvironmentQuery(
    environmentId === null
      ? null
      : botTemplateEnvironment.list({
          environmentId,
          input: { includeDeleted: true },
        }),
  );
  const canCreate = useAtomValue(botTemplateEnvironment.create.permissionAtom(environmentId));
  const canUpdate = useAtomValue(botTemplateEnvironment.update.permissionAtom(environmentId));
  const canClone = useAtomValue(botTemplateEnvironment.clone.permissionAtom(environmentId));
  const canRemove = useAtomValue(botTemplateEnvironment.remove.permissionAtom(environmentId));
  const canRestore = useAtomValue(botTemplateEnvironment.restore.permissionAtom(environmentId));
  const canImport = useAtomValue(
    botTemplateEnvironment.importDirectory.permissionAtom(environmentId),
  );
  const canExport = useAtomValue(
    botTemplateEnvironment.exportDirectory.permissionAtom(environmentId),
  );

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- opens the ?new=1 dialog once its environment and create permission are known, locking that environment
  useEffect(() => {
    if (search.new !== "1") {
      autoOpenedRef.current = false;
      return;
    }
    if (autoOpenedRef.current || environmentId === null || !canCreate) return;
    autoOpenedRef.current = true;
    setDialog({ kind: "edit", environmentId, templateId: null });
  }, [search.new, environmentId, canCreate]);

  const templates = listQuery.data?.templates ?? [];
  const modelEnvironmentId = environmentId ?? EnvironmentId.make("__no_environment__");
  const modelSettings = useEnvironmentSettings(modelEnvironmentId);
  const modelProviders =
    useAtomValue(serverEnvironment.providersValueAtom(modelEnvironmentId)) ?? [];
  const activeDialog = dialog;
  const dialogTemplate =
    activeDialog === null || activeDialog.kind === "import" || activeDialog.templateId === null
      ? null
      : (templates.find((template) => template.templateId === activeDialog.templateId) ?? null);
  const visible = templates
    .filter((template) => showDeleted || template.status !== "deleted")
    .toSorted((left, right) => left.name.localeCompare(right.name));
  const environmentLabel =
    environmentId === null
      ? null
      : (connected.find((environment) => environment.environmentId === environmentId)?.label ??
        environmentId);
  const pickEnvironment = (next: EnvironmentIdType) =>
    void navigate({ to: "/bot-templates", search: { env: next } });

  const removeTemplate = async (template: BotTemplate, mode: "soft" | "hard" = "soft") => {
    if (environmentId === null || !canRemove) return;
    const confirmMessage =
      mode === "hard"
        ? gt`Permanently delete ${{ name: template.name }}? This removes the template and all of its versions and cannot be undone.`
        : gt`Delete ${{ name: template.name }}? Existing room member instances stay pinned to their version.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await removeTemplateCommand({
      environmentId,
      input: { templateId: template.templateId, mode },
    });
    const failure = roomCommandFailure(result);
    if (failure === null) {
      setActionError(null);
      return;
    }
    const isInUse =
      result._tag === "Failure" &&
      typeof result.cause === "object" &&
      result.cause !== null &&
      /in_use|still referenced|in use/i.test(failure);
    setActionError(
      mode === "hard" && isInUse
        ? m(
            msg(
              "Cannot permanently delete this template because Bots or room member records still reference it.",
            ),
          )
        : failure,
    );
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            <T>Bot templates</T>
          </h1>
          {connected.length > 1 && environmentId !== null ? (
            <Select
              value={environmentId}
              disabled={activeDialog !== null}
              onValueChange={(value) => {
                if (typeof value === "string") pickEnvironment(EnvironmentId.make(value));
              }}
            >
              <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
                <SelectValue>{environmentLabel ?? environmentId}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {connected.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Button
            type="button"
            disabled={environmentId === null || !canCreate}
            onClick={() => {
              if (environmentId === null) return;
              setDialog({ kind: "edit", environmentId, templateId: null });
            }}
          >
            <T>New template</T>
          </Button>
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          <p className="text-muted-foreground text-sm">
            <T>
              Bot templates are reusable bot definitions. Rooms instantiate them as isolated member
              instances pinned to a version; editing or deleting a template never changes existing
              instances until they upgrade.
            </T>
          </p>
          {actionError === null ? null : (
            <p role="alert" className="text-destructive text-sm">
              {actionError}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={showDeleted}
                onCheckedChange={(checked) => setShowDeleted(checked === true)}
              />
              <T>Show deleted</T>
            </label>
            <Button
              type="button"
              variant="outline"
              disabled={environmentId === null || !canImport}
              onClick={() => {
                if (environmentId === null) return;
                setDialog({ kind: "import", environmentId });
              }}
            >
              <T>Import template</T>
            </Button>
          </div>
          {environmentId === null ? (
            <p className="p-2 text-muted-foreground text-sm">
              <T>Connect an environment to manage bot templates.</T>
            </p>
          ) : listQuery.error !== null ? (
            <p role="alert" className="p-2 text-destructive text-sm">
              {listQuery.error}
            </p>
          ) : listQuery.isPending ? (
            <p role="status" className="text-muted-foreground text-sm">
              <T>Loading templates…</T>
            </p>
          ) : visible.length === 0 ? (
            <p className="p-2 text-muted-foreground text-sm">
              <T>No bot templates yet.</T>
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {visible.map((template) => (
                <li
                  key={template.templateId}
                  className="flex flex-col gap-1.5 rounded-md border border-border/60 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium">{template.name}</span>
                      {template.status === "deleted" ? (
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                          <T>Deleted</T>
                        </span>
                      ) : null}
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                        {`v${template.headVersion}`}
                      </span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {template.status === "deleted" ? (
                        <>
                          <Button
                            type="button"
                            size="compact"
                            disabled={!canRestore}
                            onClick={() => {
                              if (environmentId === null) return;
                              setDialog({
                                kind: "restore",
                                environmentId,
                                templateId: template.templateId,
                              });
                            }}
                          >
                            <T>Restore</T>
                          </Button>
                          <Button
                            type="button"
                            size="compact"
                            variant="destructive-outline"
                            disabled={!canRemove}
                            onClick={() => void removeTemplate(template, "hard")}
                          >
                            <T>Delete permanently</T>
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            type="button"
                            size="compact"
                            variant="outline"
                            disabled={!canUpdate}
                            onClick={() => {
                              if (environmentId === null) return;
                              setDialog({
                                kind: "edit",
                                environmentId,
                                templateId: template.templateId,
                              });
                            }}
                          >
                            <T>Edit</T>
                          </Button>
                          <Button
                            type="button"
                            size="compact"
                            variant="outline"
                            onClick={() => {
                              if (environmentId === null) return;
                              setDialog({
                                kind: "versions",
                                environmentId,
                                templateId: template.templateId,
                              });
                            }}
                          >
                            <T>Versions</T>
                          </Button>
                          <Button
                            type="button"
                            size="compact"
                            variant="outline"
                            disabled={!canClone}
                            onClick={() => {
                              if (environmentId === null) return;
                              setDialog({
                                kind: "clone",
                                environmentId,
                                templateId: template.templateId,
                              });
                            }}
                          >
                            <T>Clone</T>
                          </Button>
                          <Button
                            type="button"
                            size="compact"
                            variant="outline"
                            disabled={!canExport}
                            onClick={() => {
                              if (environmentId === null) return;
                              setDialog({
                                kind: "export",
                                environmentId,
                                templateId: template.templateId,
                              });
                            }}
                          >
                            <T>Export</T>
                          </Button>
                          <Button
                            type="button"
                            size="compact"
                            variant="destructive-outline"
                            disabled={!canRemove}
                            onClick={() => void removeTemplate(template)}
                          >
                            <T>Delete</T>
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  <p className="line-clamp-2 whitespace-pre-wrap text-muted-foreground text-xs">
                    {template.spec.persona || "-"}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {`${formatModelSelectionLabel(template.spec.defaultModel, modelProviders, modelSettings)} · ${m(runtimeModeConfig[template.spec.runtimeModeLimit].label)} · ${template.spec.allowMcp ? m(msg("MCP allowed")) : m(msg("MCP blocked"))}`}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {activeDialog === null ? null : activeDialog.kind === "edit" ? (
        activeDialog.templateId === null || dialogTemplate !== null ? (
          <BotTemplateEditorDialog
            key={
              activeDialog.templateId === null
                ? `edit:new:${activeDialog.environmentId}`
                : `edit:${activeDialog.templateId}`
            }
            environmentId={activeDialog.environmentId}
            template={dialogTemplate}
            onClose={() => setDialog(null)}
          />
        ) : null
      ) : activeDialog.kind === "versions" ? (
        dialogTemplate === null ? null : (
          <BotTemplateVersionsDialog
            key={`versions:${activeDialog.templateId}`}
            environmentId={activeDialog.environmentId}
            template={dialogTemplate}
            onClose={() => setDialog(null)}
          />
        )
      ) : activeDialog.kind === "clone" ? (
        dialogTemplate === null ? null : (
          <BotTemplateCloneDialog
            key={`clone:${activeDialog.templateId}`}
            environmentId={activeDialog.environmentId}
            template={dialogTemplate}
            onClose={() => setDialog(null)}
          />
        )
      ) : activeDialog.kind === "restore" ? (
        dialogTemplate === null ? null : (
          <BotTemplateRestoreDialog
            key={`restore:${activeDialog.templateId}`}
            environmentId={activeDialog.environmentId}
            template={dialogTemplate}
            onClose={() => setDialog(null)}
          />
        )
      ) : activeDialog.kind === "export" ? (
        dialogTemplate === null ? null : (
          <BotTemplateExportDialog
            key={`export:${activeDialog.templateId}`}
            environmentId={activeDialog.environmentId}
            template={dialogTemplate}
            onClose={() => setDialog(null)}
          />
        )
      ) : (
        <BotTemplateImportDialog
          key={`import:${activeDialog.environmentId}`}
          environmentId={activeDialog.environmentId}
          onClose={() => setDialog(null)}
        />
      )}
    </SidebarInset>
  );
}
