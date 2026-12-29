// 职责：BotTemplate 的版本历史、克隆、恢复与安全导入导出弹窗。
// 边界：只调用 botTemplates.* 读模型与命令；不包含 admin 或房间权限字段。
import type {
  BotTemplate,
  BotTemplateExportDirectoryResult,
  BotTemplateImportDirectoryResult,
  EnvironmentId,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";

import { useEnvironmentQuery } from "../../state/query";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

type OptionalVersionParse =
  | { readonly ok: true; readonly version: number | null }
  | { readonly ok: false };

function parseOptionalVersion(value: string): OptionalVersionParse {
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: true, version: null };
  if (!/^\d+$/u.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? { ok: true, version: parsed } : { ok: false };
}

export function BotTemplateVersionsDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly template: BotTemplate;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const query = useEnvironmentQuery(
    botTemplateEnvironment.listVersions({
      environmentId: props.environmentId,
      input: { templateId: props.template.templateId },
    }),
  );
  const versions =
    query.data?.versions.toSorted((left, right) => right.version - left.version) ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Template versions</T>
          </DialogTitle>
          <DialogDescription>
            {m(msg`Version history for ${{ name: props.template.name }}.`)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {query.error !== null ? (
            <p role="alert" className="text-sm text-destructive">
              {query.error}
            </p>
          ) : query.data === null ? (
            <p role="status" className="text-xs text-muted-foreground">
              <T>Loading versions…</T>
            </p>
          ) : (
            <ol className="flex flex-col gap-2">
              {versions.map((version) => (
                <li
                  key={version.version}
                  className="rounded-md border border-border/60 p-2 text-xs"
                >
                  <p className="font-medium">
                    {`v${version.version}`}
                    {version.version === props.template.headVersion ? (
                      <span className="ms-1.5 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                        <T>Head</T>
                      </span>
                    ) : null}
                  </p>
                  <p className="text-muted-foreground">
                    {version.changeNote?.trim() || m(msg("No change note"))}
                  </p>
                  <p className="text-muted-foreground">
                    <RelativeTime timestamp={version.createdAt} />
                  </p>
                </li>
              ))}
            </ol>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={props.onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function BotTemplateCloneDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly template: BotTemplate;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(`${props.template.name} copy`);
  const [version, setVersion] = useState(String(props.template.headVersion));
  const cloneTemplate = useAtomCommand(botTemplateEnvironment.clone, { reportFailure: false });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsedVersion = parseOptionalVersion(version);
  const valid = name.trim().length > 0 && parsedVersion.ok && !submitting;
  const submit = async () => {
    if (!valid || !parsedVersion.ok) return;
    setSubmitting(true);
    setError(null);
    const result = await cloneTemplate({
      environmentId: props.environmentId,
      input: {
        sourceTemplateId: props.template.templateId,
        ...(parsedVersion.version !== null && parsedVersion.version !== props.template.headVersion
          ? { sourceVersion: parsedVersion.version }
          : {}),
        name: name.trim(),
      },
    });
    setSubmitting(false);
    setError(roomCommandFailure(result));
    if (result._tag === "Success") props.onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Clone template</T>
          </DialogTitle>
          <DialogDescription>
            <T>Start a new template from this definition.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Name</T>
            </span>
            <Input
              value={name}
              disabled={submitting}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Source version</T>
            </span>
            <Input
              value={version}
              disabled={submitting}
              aria-invalid={!parsedVersion.ok || undefined}
              onChange={(event) => setVersion(event.currentTarget.value)}
            />
          </label>
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={submitting} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={!valid} onClick={() => void submit()}>
            <T>Clone</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function BotTemplateRestoreDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly template: BotTemplate;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState("");
  const restoreTemplate = useAtomCommand(botTemplateEnvironment.restore, { reportFailure: false });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = !submitting;
  const submit = async () => {
    if (!valid) return;
    setSubmitting(true);
    setError(null);
    const result = await restoreTemplate({
      environmentId: props.environmentId,
      input: {
        templateId: props.template.templateId,
        ...(name.trim().length > 0 ? { newName: name.trim() } : {}),
      },
    });
    setSubmitting(false);
    setError(roomCommandFailure(result));
    if (result._tag === "Success") props.onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Restore template</T>
          </DialogTitle>
          <DialogDescription>
            <T>Restore this deleted template. Give it a new name if the old name is taken.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>New name (optional)</T>
            </span>
            <Input
              value={name}
              disabled={submitting}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={submitting} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={!valid} onClick={() => void submit()}>
            <T>Restore</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function BotTemplateImportDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const canImport = useAtomValue(
    botTemplateEnvironment.importDirectory.permissionAtom(props.environmentId),
  );
  const [directoryPath, setDirectoryPath] = useState("");
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BotTemplateImportDirectoryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const importTemplate = useAtomCommand(botTemplateEnvironment.importDirectory, {
    reportFailure: false,
  });
  const submit = async () => {
    if (!canImport || submitting || directoryPath.trim().length === 0) return;
    setSubmitting(true);
    setError(null);
    const imported = await importTemplate({
      environmentId: props.environmentId,
      input: {
        directoryPath: directoryPath.trim(),
        ...(name.trim().length > 0 ? { name: name.trim() } : {}),
      },
    });
    setSubmitting(false);
    setError(roomCommandFailure(imported));
    if (imported._tag === "Success") setResult(imported.value);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import template</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Import a bot template from a directory. Unsafe files (dotfiles, credentials, binaries)
              are skipped with warnings.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Directory path</T>
            </span>
            <Input
              value={directoryPath}
              onChange={(event) => setDirectoryPath(event.currentTarget.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Name (optional)</T>
            </span>
            <Input value={name} onChange={(event) => setName(event.currentTarget.value)} />
          </label>
          {result === null ? null : (
            <div role="status" className="flex flex-col gap-1 text-xs">
              <p>{m(msg`Imported ${{ name: result.template.name }}.`)}</p>
              {result.warnings.length === 0 ? null : (
                <ul>
                  {result.warnings.map((warning) => (
                    <li
                      key={`${warning.code}:${warning.path}`}
                    >{`${warning.code}: ${warning.path} (${warning.message})`}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            disabled={!canImport || submitting || directoryPath.trim().length === 0}
            onClick={() => void submit()}
          >
            <T>Import</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function BotTemplateExportDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly template: BotTemplate;
  readonly onClose: () => void;
}) {
  const canExport = useAtomValue(
    botTemplateEnvironment.exportDirectory.permissionAtom(props.environmentId),
  );
  const [directoryPath, setDirectoryPath] = useState("");
  const m = useMessages();
  const [version, setVersion] = useState(String(props.template.headVersion));
  const [overwrite, setOverwrite] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BotTemplateExportDirectoryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const exportTemplate = useAtomCommand(botTemplateEnvironment.exportDirectory, {
    reportFailure: false,
  });
  const parsedVersion = parseOptionalVersion(version);
  const valid = canExport && !submitting && directoryPath.trim().length > 0 && parsedVersion.ok;
  const submit = async () => {
    if (!valid || !parsedVersion.ok) return;
    setSubmitting(true);
    setError(null);
    const exported = await exportTemplate({
      environmentId: props.environmentId,
      input: {
        templateId: props.template.templateId,
        ...(parsedVersion.version !== null && parsedVersion.version !== props.template.headVersion
          ? { version: parsedVersion.version }
          : {}),
        directoryPath: directoryPath.trim(),
        overwrite,
      },
    });
    setSubmitting(false);
    setError(roomCommandFailure(exported));
    if (exported._tag === "Success") setResult(exported.value);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Export template</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Export this template to a directory. Existing files are only replaced when overwrite
              is selected.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Directory path</T>
            </span>
            <Input
              value={directoryPath}
              disabled={submitting}
              onChange={(event) => setDirectoryPath(event.currentTarget.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">
              <T>Version</T>
            </span>
            <Input
              value={version}
              disabled={submitting}
              aria-invalid={!parsedVersion.ok || undefined}
              onChange={(event) => setVersion(event.currentTarget.value)}
            />
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={overwrite}
              disabled={submitting}
              onCheckedChange={(checked) => setOverwrite(checked === true)}
            />
            <T>Overwrite existing files</T>
          </label>
          {result === null ? null : (
            <div role="status" className="flex flex-col gap-1 text-xs">
              <p>
                {m(
                  msg`Exported v${{ version: result.version }} to ${{ path: result.directoryPath }}.`,
                )}
              </p>
              {result.filesWritten.length === 0 ? null : (
                <ul>
                  {result.filesWritten.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={submitting} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={!valid} onClick={() => void submit()}>
            <T>Export</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
