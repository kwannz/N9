// 职责：设置 › 全局指令：查看并编辑所选环境机器上的全局 AGENTS.md 与 CLAUDE.md。
// 边界：只经 serverEnvironment.globalInstructions / writeGlobalInstructions 读写；磁盘文件是唯一真源。
// 不变量：保存总带上最近读到的 etag，冲突时保留草稿并提示重新载入；没有 providers:manage 时既不读也不写（文件含所有者的私人规则）。
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  GlobalInstructionsError,
  type GlobalInstructionsFile,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const isGlobalInstructionsError = Schema.is(GlobalInstructionsError);

export function SettingsGlobalInstructionsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const editable = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Global instructions`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentInstructions
              key={environment.environmentId}
              environment={environment}
              canEdit={editable.has(environment.environmentId)}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentInstructions({
  environment,
  canEdit,
}: {
  readonly environment: SettingsTarget;
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  // Reading also needs providers:manage: these files hold the owner's personal agent rules.
  const query = useEnvironmentQuery(
    canEdit
      ? serverEnvironment.globalInstructions({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
  );
  return (
    <SettingsSection title={environment.label}>
      {!canEdit ? (
        <Text className="p-4 text-sm text-foreground-muted">
          <T>You do not have permission to manage providers on this environment.</T>
        </Text>
      ) : query.data === null ? (
        <View className="gap-2 p-4">
          <Text className="text-sm text-foreground-muted">
            {query.error ?? gt`Reading global instructions…`}
          </Text>
          {query.error === null ? null : (
            <Button label={gt`Try again`} size="compact" onPress={() => query.refresh()} />
          )}
        </View>
      ) : (
        <>
          <InstructionsEditor
            environment={environment}
            file={query.data.agents}
            readers={gt`Read by Codex and N9 Harness in every project on this machine.`}
            onReload={() => query.refresh()}
          />
          <InstructionsEditor
            environment={environment}
            file={query.data.claude}
            readers={gt`Read by Claude Code and N9 Harness in every project on this machine.`}
            onReload={() => query.refresh()}
          />
        </>
      )}
    </SettingsSection>
  );
}

function InstructionsEditor({
  environment,
  file,
  readers,
  onReload,
}: {
  readonly environment: SettingsTarget;
  readonly file: GlobalInstructionsFile;
  readonly readers: string;
  readonly onReload: () => void;
}) {
  const gt = useGT();
  const write = useAtomCommand(serverEnvironment.writeGlobalInstructions, {
    reportFailure: false,
    reportDefect: false,
  });
  const title = file.path.split(/[\\/]/u).at(-1) ?? file.path;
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

  async function save() {
    setSaving(true);
    setError(null);
    const result = await write({
      environmentId: environment.environmentId,
      input: { which: file.kind, content: draft, expectedEtag: base.etag },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setBase(result.value);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    if (isGlobalInstructionsError(failure) && failure.reason === "conflict") {
      setError(
        gt`This file changed on disk after it was loaded. Reload to get the latest version; your edits stay in the editor.`,
      );
    } else if (isGlobalInstructionsError(failure) && failure.reason === "too_large") {
      setError(gt`This file is over the 256 KiB limit.`);
    } else {
      setError(gt`Couldn't save this file. Try again.`);
    }
  }

  return (
    <View className="gap-2 border-t border-border-subtle p-4">
      <Text textRole="body" className="text-foreground">
        {title}
        {dirty
          ? ` · ${gt`Unsaved changes`}`
          : base.content === null
            ? ` · ${gt`Not created yet`}`
            : ""}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {readers}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted" selectable>
        {file.path}
      </Text>
      <TextInput
        accessibilityLabel={gt`${{ file: title }} contents`}
        placeholder={gt`Instructions every agent session on this machine follows.`}
        placeholderTextColorClassName="accent-foreground-muted"
        className="min-h-48 rounded-lg border border-border-subtle px-3 py-2 font-mono text-sm text-foreground"
        multiline
        textAlignVertical="top"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        editable={!saving}
        value={draft}
        onChangeText={setDraft}
      />
      {error === null ? null : (
        <Text accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
          {error}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={gt`Save`}
          tone="contrast"
          size="compact"
          loading={saving}
          disabled={!dirty || saving}
          onPress={() => void save()}
        />
        <Button
          label={gt`Revert`}
          size="compact"
          disabled={!dirty || saving}
          onPress={() => {
            setDraft(base.content ?? "");
            setError(null);
          }}
        />
        <Button label={gt`Reload`} size="compact" tone="text" onPress={onReload} />
      </View>
    </View>
  );
}
