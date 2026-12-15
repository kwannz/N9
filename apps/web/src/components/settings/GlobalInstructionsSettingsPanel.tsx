// 职责：设置页「全局指令」：查看并编辑所选环境机器上的全局 AGENTS.md 与 CLAUDE.md。
// 边界：只经 serverEnvironment.globalInstructions / writeGlobalInstructions 读写；磁盘文件是唯一真源，这里不缓存副本。
// 不变量：保存总带上最近读到的 etag，冲突时保留草稿、提示重新载入；没有 providers:manage 时只读。
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  GlobalInstructionsFailureReason,
  GlobalInstructionsFile,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

const failureReason = (cause: Cause.Cause<unknown>): GlobalInstructionsFailureReason | null => {
  const error = Cause.squash(cause);
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "GlobalInstructionsError" &&
    "reason" in error
    ? (error.reason as GlobalInstructionsFailureReason)
    : null;
};

export function GlobalInstructionsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          {gt`Connect an environment to edit its global instructions.`}
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <GlobalInstructionsEditors
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function GlobalInstructionsEditors({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canEdit = useAtomValue(
    serverEnvironment.writeGlobalInstructions.permissionAtom(environmentId),
  );
  // Reading also needs providers:manage: these files hold the owner's personal agent rules.
  const query = useEnvironmentQuery(
    canEdit ? serverEnvironment.globalInstructions({ environmentId, input: {} }) : null,
    useMessages(),
  );
  if (!canEdit) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="global-instructions" title={gt`Global instructions`}>
          <SettingsRow
            title={<T>You do not have permission to manage providers on this environment.</T>}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  if (query.data === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="global-instructions" title={gt`Global instructions`}>
          {query.error === null ? (
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <Spinner size="sm" tone="muted" />
                  <T>Reading global instructions…</T>
                </span>
              }
              role="status"
              aria-busy="true"
            />
          ) : (
            <SettingsRow
              title={<T>Couldn't read global instructions</T>}
              description={<span role="alert">{query.error}</span>}
              control={
                <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                  <T>Try again</T>
                </Button>
              }
            />
          )}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <InstructionsEditor
        id="global-agents-md"
        readers={gt`Read by Codex and N9 Harness in every project on this machine.`}
        environmentId={environmentId}
        file={query.data.agents}
        canEdit={canEdit}
        onReload={() => query.refresh()}
      />
      <InstructionsEditor
        id="global-claude-md"
        readers={gt`Read by Claude Code and N9 Harness in every project on this machine.`}
        environmentId={environmentId}
        file={query.data.claude}
        canEdit={canEdit}
        onReload={() => query.refresh()}
      />
    </SettingsPageContainer>
  );
}

function InstructionsEditor({
  id,
  readers,
  environmentId,
  file,
  canEdit,
  onReload,
}: {
  readonly id: string;
  readonly readers: string;
  readonly environmentId: EnvironmentId;
  readonly file: GlobalInstructionsFile;
  readonly canEdit: boolean;
  readonly onReload: () => void;
}) {
  const gt = useGT();
  // AGENTS.md or CLAUDE.md: the file name, which is not translated.
  const title = file.path.split(/[\\/]/u).at(-1) ?? file.path;
  const write = useAtomCommand(serverEnvironment.writeGlobalInstructions, {
    reportFailure: false,
  });
  // The last version known on disk: the read, a reload, or this editor's own save.
  const [base, setBase] = useState(file);
  const [loaded, setLoaded] = useState(file);
  const [draft, setDraft] = useState(file.content ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A reload replaces the base; an untouched draft follows it, an edited one stays.
  if (loaded !== file) {
    setLoaded(file);
    setBase(file);
    if (draft === (base.content ?? "")) setDraft(file.content ?? "");
    setError(null);
  }
  const dirty = draft !== (base.content ?? "");

  const save = async () => {
    setSaving(true);
    setError(null);
    const result = await write({
      environmentId,
      input: { which: file.kind, content: draft, expectedEtag: base.etag },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setBase(result.value);
      return;
    }
    switch (failureReason(result.cause)) {
      case "conflict":
        setError(
          gt`This file changed on disk after it was loaded. Reload to get the latest version; your edits stay in the editor.`,
        );
        return;
      case "too_large":
        setError(gt`This file is over the 256 KiB limit.`);
        return;
      default:
        setError(gt`Couldn't save this file. Try again.`);
    }
  };

  return (
    <SettingsSection
      id={id}
      title={title}
      description={
        <span className="flex flex-col gap-0.5">
          <span>{readers}</span>
          <span className="font-mono text-xs break-all">{file.path}</span>
        </span>
      }
      headerAction={
        dirty ? (
          <Badge variant="warning">
            <T>Unsaved changes</T>
          </Badge>
        ) : base.content === null ? (
          <Badge variant="outline">
            <T>Not created yet</T>
          </Badge>
        ) : null
      }
    >
      <div className="space-y-3 p-3 sm:p-4">
        <div className="font-mono">
          <Textarea
            aria-label={gt`${{ file: title }} contents`}
            rows={14}
            spellCheck={false}
            readOnly={!canEdit}
            value={draft}
            placeholder={gt`Instructions every agent session on this machine follows.`}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onReload}>
            <T>Reload</T>
          </Button>
          {canEdit ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!dirty || saving}
                onClick={() => {
                  setDraft(base.content ?? "");
                  setError(null);
                }}
              >
                <T>Revert</T>
              </Button>
              <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
                {saving ? <Spinner size="sm" /> : null}
                <T>Save</T>
              </Button>
            </>
          ) : null}
        </div>
      </div>
    </SettingsSection>
  );
}
