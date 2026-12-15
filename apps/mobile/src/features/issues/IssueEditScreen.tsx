/**
 * 职责：本地 issue 的 title / body / blockedBy 单字段编辑页：草稿、blocker 芯片与保存。
 * 边界：只调 issueEnvironment.update；写权限由 useIssueAccess 门控，纯逻辑来自 shared.
 * 核心不变量：保存补丁只带被编辑的字段，改 blockedBy 绝不覆写 body；未改动或非法输入不可保存。
 */
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { issueEnvironment, refreshIssueLists } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";
import {
  blockerKeysOf,
  buildIssueFieldUpdatePatch,
  normalizeBlockerKeys,
  parseBlockerKeyText,
  toggleBlockerKey,
} from "@n9tools/shared/issueDependencies";
import { issueTarget, type IssueParams } from "./issueParams";
import { issueCommandError, useIssueAccess } from "./issuePresentation";

type IssueEditParams = IssueParams & { readonly field: "title" | "body" | "blockedBy" };

export function IssueEditScreen({ route }: StaticScreenProps<IssueEditParams>) {
  const params = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const target = issueTarget(params);
  const detailQuery = useEnvironmentQuery(issueEnvironment.detail(target));
  const detail = detailQuery.data;
  const access = useIssueAccess(params, detail);
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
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
  const blockers = isBlockers ? parseBlockerKeyText(value, params.issueKey) : [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const allowed = access?.edit === true;
  const unchanged = draft === null || draft === original;
  const invalid = isTitle && value.trim().length === 0;
  const save = async () => {
    if (!allowed || unchanged || invalid || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const failure = issueCommandError(
      await update({
        ...target,
        input: {
          ...target.input,
          ...buildIssueFieldUpdatePatch(params.field, value, params.issueKey),
        },
      }),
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
    <PullRequestSheetContent
      busy={busy}
      title={isTitle ? gt`Edit title` : isBlockers ? gt`Edit blocked by` : gt`Edit description`}
      subtitle={`${detail?.displayKey ?? params.issueKey} · ${params.scope}`}
      footer={
        <Button
          fullWidth
          tone="contrast"
          label={busy ? gt`Saving…` : gt`Save`}
          loading={busy}
          disabled={!allowed || unchanged || invalid || original === null}
          onPress={() => void save()}
        />
      }
    >
      <TextInput
        multiline={!isTitle && !isBlockers}
        editable={!busy && original !== null}
        autoFocus
        accessibilityLabel={
          isTitle ? gt`Issue title` : isBlockers ? gt`Blocked by issue keys` : gt`Issue description`
        }
        placeholder={
          isTitle
            ? gt({ context: "issue title field" })`Title`
            : isBlockers
              ? gt`Keys in this project, like #12, #15`
              : gt`Write in Markdown…`
        }
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={isTitle || isBlockers ? 1024 : 65536}
        value={value}
        onChangeText={setDraft}
        returnKeyType={isTitle ? "done" : undefined}
        onSubmitEditing={isTitle ? () => void save() : undefined}
        className={
          isTitle || isBlockers
            ? "min-h-12 rounded-[20px] bg-grouped-card px-4 text-base text-foreground"
            : "min-h-48 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
        }
        style={isTitle || isBlockers ? undefined : { textAlignVertical: "top" }}
      />
      {isBlockers ? (
        <View className="gap-1.5">
          <View className="flex-row flex-wrap gap-2">
            {blockers.map((key) => (
              <Chip
                key={key}
                label={`#${key}`}
                size="small"
                accessibilityLabel={gt`Remove blocker ${{ key }}`}
                onPress={() =>
                  setDraft(toggleBlockerKey(blockers, key, params.issueKey).join(", "))
                }
              />
            ))}
          </View>
          {detail ? (
            <Text className="text-xs text-foreground-muted">
              {gt`Only issues in this project can block it; a cycle is refused by the tracker.`}
            </Text>
          ) : null}
        </View>
      ) : null}
      {detail && !allowed ? (
        <Text className="text-xs text-foreground-muted">
          {access?.blocked ?? gt`You can't edit this issue.`}
        </Text>
      ) : null}
      {error || detailQuery.error ? (
        <Text selectable className="text-sm text-danger-foreground">
          {error ?? detailQuery.error}
        </Text>
      ) : null}
    </PullRequestSheetContent>
  );
}
