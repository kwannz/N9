// 职责：设置 › 全局指令（Nitro UI）：查看并编辑所选环境机器上的全局 AGENTS.md 与 CLAUDE.md。
// 边界：只经 serverEnvironment.globalInstructions / writeGlobalInstructions 读写；磁盘文件是唯一真源。
// 不变量：保存总带上最近读到的 etag，冲突时保留草稿并提示重新载入；没有 providers:manage 时既不读也不写（文件含所有者的私人规则）。
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t4tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  GlobalInstructionsError,
  type GlobalInstructionsFile,
} from "@t4tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

const isGlobalInstructionsError = Schema.is(GlobalInstructionsError);

export function GlobalInstructionsScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? <Note>{m(msg("Select a connected environment."))}</Note> : null}
      {targets.map((target) => (
        <EnvironmentInstructions key={target.environmentId} target={target} />
      ))}
    </SettingsPage>
  );
}

function EnvironmentInstructions(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const canManage = useEnvironmentScope(props.target.environmentId, AuthProvidersManageScope);
  // Reading also needs providers:manage, so without it the files are never requested.
  if (!canManage) {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock
          lines={[m(msg("You do not have permission to manage providers on this environment."))]}
        />
      </GroupedSection>
    );
  }
  return <ManagedInstructions target={props.target} />;
}

function ManagedInstructions(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const { environmentId } = props.target;
  const atom = serverEnvironment.globalInstructions({ environmentId, input: {} });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const data = AsyncResult.getOrElse(result, () => null);
  if (data === null) {
    return (
      <GroupedSection title={props.target.label}>
        {result._tag === "Failure" ? (
          <TextBlock lines={[m(msg("Couldn't read global instructions."))]} tone="danger" />
        ) : (
          <TextBlock lines={[m(msg("Reading global instructions…"))]} />
        )}
        <ActionRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={refresh} />
      </GroupedSection>
    );
  }
  return (
    <>
      <InstructionsEditor
        environmentId={environmentId}
        file={data.agents}
        readers={m(msg("Read by Codex and N9 Harness in every project on this machine."))}
        onReload={refresh}
      />
      <InstructionsEditor
        environmentId={environmentId}
        file={data.claude}
        readers={m(msg("Read by Claude Code and N9 Harness in every project on this machine."))}
        onReload={refresh}
      />
    </>
  );
}

function InstructionsEditor(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly file: GlobalInstructionsFile;
  readonly readers: string;
  readonly onReload: () => void;
}) {
  const m = useMessages();
  const { file } = props;
  const title = file.path.split(/[\\/]/u).at(-1) ?? file.path;
  // The last version known on disk: the read, a reload, or this editor's own save.
  const [base, setBase] = useState(file);
  const [loaded, setLoaded] = useState(file);
  const [draft, setDraft] = useState(file.content ?? "");
  // The field is uncontrolled; a new key reseeds it after Revert or a reload.
  const [fieldKey, setFieldKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A reload replaces the base; an untouched draft follows it, an edited one stays.
  if (loaded !== file) {
    setLoaded(file);
    setBase(file);
    if (draft === (base.content ?? "")) {
      setDraft(file.content ?? "");
      setFieldKey((key) => key + 1);
    }
    setError(null);
  }
  const dirty = draft !== (base.content ?? "");

  const save = async () => {
    setSaving(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.writeGlobalInstructions,
      {
        environmentId: props.environmentId,
        input: { which: file.kind, content: draft, expectedEtag: base.etag },
      },
      { reportFailure: false, reportDefect: false },
    );
    setSaving(false);
    if (result._tag === "Success") {
      setBase(result.value);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    if (isGlobalInstructionsError(failure) && failure.reason === "conflict") {
      setError(
        m(
          msg(
            "This file changed on disk after it was loaded. Reload to get the latest version; your edits stay in the editor.",
          ),
        ),
      );
    } else if (isGlobalInstructionsError(failure) && failure.reason === "too_large") {
      setError(m(msg("This file is over the 256 KiB limit.")));
    } else {
      setError(m(msg("Couldn't save this file. Try again.")));
    }
  };

  const status = dirty
    ? m(msg("Unsaved changes"))
    : base.content === null
      ? m(msg("Not created yet"))
      : null;
  return (
    <GroupedSection title={status === null ? title : `${title} · ${status}`}>
      <TextBlock lines={[props.readers, file.path]} />
      <FieldRow
        key={fieldKey}
        placeholder={m(msg("Instructions every agent session on this machine follows."))}
        defaultValue={draft}
        multiline
        onChange={setDraft}
      />
      {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
      <ActionRow
        icon="checkmark"
        title={m(msg("Save"))}
        busy={saving}
        disabled={!dirty}
        onPress={() => void save()}
      />
      <ActionRow
        icon="arrow.uturn.backward"
        title={m(msg("Revert"))}
        disabled={!dirty || saving}
        onPress={() => {
          setDraft(base.content ?? "");
          setFieldKey((key) => key + 1);
          setError(null);
        }}
      />
      <ActionRow icon="arrow.clockwise" title={m(msg("Reload"))} onPress={props.onReload} />
    </GroupedSection>
  );
}
