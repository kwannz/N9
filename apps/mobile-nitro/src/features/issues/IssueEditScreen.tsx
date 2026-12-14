/**
 * 职责：Nitro 端本地 issue 的 title / body / blockedBy 单字段编辑页：草稿、blocker 芯片与保存。
 * 边界：只调 issues.update；写权限由 useIssueAccess 门控，纯逻辑来自 `@t4tools/shared/issueDependencies`.
 * 核心不变量：保存补丁只带被编辑的字段，改 blockedBy 绝不覆写 body；未改动或非法输入不可保存。
 */
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t4tools/client-runtime/state/runtime";
import {
  blockerKeysOf,
  buildIssueFieldUpdatePatch,
  normalizeBlockerKeys,
  parseBlockerKeyText,
  toggleBlockerKey,
} from "@t4tools/shared/issueDependencies";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, issues } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { issueTarget, refreshIssueLists, useIssueAccess } from "./issueAccess.ts";

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

/** apps/mobile's IssueEditScreen: the issue's title or description, saved with Save. */
export function IssueEditScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["IssueEdit"];
  const target = issueTarget(params);
  const detailResult = useAtomValue(issues.detail(target));
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError = detailResult._tag === "Failure" ? formatQueryError(detailResult.cause) : null;
  const access = useIssueAccess(params, detail);
  const isTitle = params.field === "title";
  const isBlockers = params.field === "blockedBy";
  const original = detail
    ? isBlockers
      ? normalizeBlockerKeys(blockerKeysOf(detail.blockedBy ?? []), params.issueKey).join(", ")
      : isTitle
        ? detail.title
        : detail.body
    : null;
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? original ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const allowed = access?.edit === true;
  const unchanged = draft === null || draft === original;
  const invalid = isTitle && value.trim().length === 0;
  const blockers = isBlockers ? parseBlockerKeyText(value, params.issueKey) : [];
  const editorRef = useRef<TextInputRef | null>(null);
  const dropBlocker = (key: string) => {
    const next = toggleBlockerKey(blockers, key, params.issueKey).join(", ");
    setDraft(next);
    editorRef.current?.setText(next);
  };
  const canSave = allowed && !unchanged && !invalid && original !== null && !busy;

  const save = async () => {
    if (!canSave || inFlight.current) return;
    inFlight.current = true;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    const failure = commandError(
      await runAtomCommand(
        appAtomRegistry,
        issues.update,
        {
          ...target,
          input: {
            ...target.input,
            ...buildIssueFieldUpdatePatch(params.field, value, params.issueKey),
          },
        },
        { reportFailure: false },
      ),
    );
    inFlight.current = false;
    setBusy(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refreshIssueLists(target.environmentId);
    navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: isTitle
            ? m(msg("Edit title"))
            : isBlockers
              ? m(msg("Edit blocked by"))
              : m(msg("Edit description")),
          subtitle: `${detail?.displayKey ?? params.issueKey} · ${params.scope}`,
        }}
      />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {original === null ? (
          <View
            key="pending"
            layout={{ height: isTitle ? 48 : 192 }}
            style={{ background: theme.groupedCard, cornerRadius: 20 }}
          />
        ) : (
          <View
            key="field"
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: isTitle ? 0 : 8 }}
            style={{ background: theme.groupedCard, cornerRadius: 20 }}
          >
            <TextInput
              defaultValue={original}
              multiline={!isTitle && !isBlockers}
              placeholder={
                isTitle
                  ? m(msg({ context: "issue title field" })`Title`)
                  : isBlockers
                    ? m(msg("Keys in this project, like #12, #15"))
                    : m(msg("Write in Markdown…"))
              }
              onTextChanged={(change) => setDraft(change.text)}
              ref={(input) => {
                editorRef.current = input;
                focusOnMount(input);
              }}
              layout={isTitle || isBlockers ? { height: 48 } : { minHeight: 192 }}
            />
          </View>
        )}
        {isBlockers && original !== null ? (
          <View key="blockers" layout={{ gap: 6 }}>
            {blockers.length === 0 ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {m(msg("Nothing blocks this issue."))}
              </Text>
            ) : (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {blockers.map((key) => (
                  <Pressable key={key} onPress={() => dropBlocker(key)}>
                    <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
                      {`#${key}  ×`}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(
                msg("Only issues in this project can block it; a cycle is refused by the tracker."),
              )}
            </Text>
          </View>
        ) : null}
        {detail && !allowed ? (
          <Text key="blocked" fontSize={13} color={theme.secondary} numberOfLines={0}>
            {access?.blocked ?? m(msg("You can't edit this issue."))}
          </Text>
        ) : null}
        {(error ?? detailError) ? (
          <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
            {error ?? detailError ?? ""}
          </Text>
        ) : null}
        <Pressable
          key="save"
          onPress={() => void save()}
          layout={{ height: 50, justifyContent: "center", alignItems: "center" }}
          style={{
            background: canSave ? theme.prominentAction : theme.groupedCard,
            cornerRadius: 25,
          }}
        >
          <Text
            fontSize={17}
            fontWeight="semibold"
            color={canSave ? theme.prominentActionForeground : theme.tertiary}
          >
            {busy ? m(msg("Saving…")) : m(msg("Save"))}
          </Text>
        </Pressable>
      </ScrollPage>
    </View>
  );
}
