/**
 * 职责：Nitro 端本地 issue 新建界面：挑环境与项目、标题/描述、同项目 blocker key，提交后回列表。
 * 边界：只调用 issues.create 与项目/环境读模型；写权限由 create 的 permissionAtom 门控。
 * 核心不变量：无可写目标不渲染表单；blocker 恒去自环去重；成功后刷新列表再返回。
 */
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t4tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type ProjectId as ProjectIdType,
} from "@t4tools/contracts";
import {
  initialCreateTarget,
  localCreateTargets,
  parseBlockerKeyText,
  toggleBlockerKey,
  type LocalCreateTarget,
} from "@t4tools/shared/issueDependencies";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, forgeEnvironmentsAtom, issues } from "../../state/forge.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { refreshIssueLists } from "./issueAccess.ts";

/** apps/mobile's IssueCreateScreen: a local issue filed into one of this device's projects. */
export function IssueCreateScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["IssueCreate"];
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const targets = localCreateTargets({
    environments: environments
      .filter((environment) => environment.connected && environment.issues)
      .map((environment) => ({
        environmentId: String(environment.environmentId),
        label: environment.label,
      })),
    // 非 hook 快照：真正提交时还会被 permissionAtom 再挡一次。
    permitted: new Set(
      environments
        .filter(
          (environment) =>
            environment.connected &&
            environment.issues &&
            readEnvironmentScope(environment.environmentId, AuthSourceControlWriteScope),
        )
        .map((environment) => String(environment.environmentId)),
    ),
    projects: projects.map((project) => ({
      environmentId: String(project.environmentId),
      projectId: String(project.id),
      title: project.title,
    })),
  });
  const initial = initialCreateTarget(targets, params ?? {});
  const [chosen, setChosen] = useState(initial);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [blockerText, setBlockerText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blockers = parseBlockerKeyText(blockerText, "");
  const canCreate = useAtomValue(
    issues.create.permissionAtom(
      chosen === null ? null : EnvironmentId.make(chosen.environment.environmentId),
    ),
  );
  const ready = chosen !== null && canCreate && title.trim().length > 0;

  const chooseEnvironment = (target: LocalCreateTarget) =>
    setChosen({ environment: target.environment, project: target.projects[0]! });
  const chooseProject = (projectId: string) => {
    if (chosen === null) return;
    const target = targets.find(
      (candidate) => candidate.environment.environmentId === chosen.environment.environmentId,
    );
    const project = target?.projects.find((candidate) => candidate.projectId === projectId);
    if (project !== undefined) setChosen({ environment: chosen.environment, project });
  };
  const submit = async () => {
    if (!ready || chosen === null || busy) return;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    const projectId = ProjectId.make(chosen.project.projectId) as ProjectIdType;
    const environmentId = EnvironmentId.make(chosen.environment.environmentId);
    const failure = commandError(
      await runAtomCommand(
        appAtomRegistry,
        issues.create,
        {
          environmentId,
          input: {
            projectId,
            tracker: IssueTrackerKind.make("local"),
            host: "local",
            scope: String(projectId),
            title: title.trim(),
            body,
            labels: [],
            assignees: [],
            ...(blockers.length > 0 ? { blockedBy: [...blockers] } : {}),
          },
        },
        { reportFailure: false },
      ),
    );
    setBusy(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refreshIssueLists(environmentId);
    navigation.goBack();
  };

  const environmentTarget =
    chosen === null
      ? undefined
      : targets.find(
          (candidate) => candidate.environment.environmentId === chosen.environment.environmentId,
        );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("New issue")),
          subtitle:
            chosen === null
              ? m(msg("Local issues"))
              : `${chosen.environment.label} · ${chosen.project.title}`,
        }}
      />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {chosen === null ? (
          <Text key="none" fontSize={14} color={theme.secondary} numberOfLines={0}>
            {targets.length === 0
              ? m(
                  msg(
                    "No environment here can file issues. Connect one, or check this device's permissions.",
                  ),
                )
              : m(msg("Pick an environment and project to file into."))}
          </Text>
        ) : (
          <View key="form" layout={{ gap: 12 }}>
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <FilterMenuChip
                label={chosen.environment.label}
                accessibilityTitle={m(msg("Change environment"))}
                items={targets.map((target) => ({
                  id: target.environment.environmentId,
                  group: m(msg("Environment")),
                  title: target.environment.label,
                  on: target.environment.environmentId === chosen.environment.environmentId,
                }))}
                onSelect={(id) => {
                  const target = targets.find(
                    (candidate) => candidate.environment.environmentId === id,
                  );
                  if (target !== undefined) chooseEnvironment(target);
                }}
              />
              <FilterMenuChip
                label={chosen.project.title}
                accessibilityTitle={m(msg("Change project"))}
                items={(environmentTarget?.projects ?? []).map((project) => ({
                  id: project.projectId,
                  group: m(msg("Project")),
                  title: project.title,
                  on: project.projectId === chosen.project.projectId,
                }))}
                onSelect={chooseProject}
              />
            </View>
            <View
              layout={{ paddingLeft: 16, paddingRight: 16, justifyContent: "center", height: 48 }}
              style={{ background: theme.groupedCard, cornerRadius: 20 }}
            >
              <TextInput
                defaultValue=""
                placeholder={m(msg({ context: "issue title field" })`Title`)}
                onTextChanged={(change) => setTitle(change.text)}
                layout={{ height: 48 }}
              />
            </View>
            <View
              layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
              style={{ background: theme.groupedCard, cornerRadius: 20 }}
            >
              <TextInput
                defaultValue=""
                multiline
                placeholder={m(msg("Write in Markdown…"))}
                onTextChanged={(change) => setBody(change.text)}
                layout={{ minHeight: 128 }}
              />
            </View>
            <View layout={{ gap: 6 }}>
              <Text fontSize={13} fontWeight="medium" color={theme.secondary} numberOfLines={0}>
                {m(msg("Blocked by (optional)"))}
              </Text>
              <View
                layout={{ paddingLeft: 16, paddingRight: 16, justifyContent: "center", height: 44 }}
                style={{ background: theme.groupedCard, cornerRadius: 20 }}
              >
                <TextInput
                  defaultValue=""
                  placeholder={m(msg("Keys in this project, like #12, #15"))}
                  onTextChanged={(change) => setBlockerText(change.text)}
                  layout={{ height: 44 }}
                />
              </View>
              {blockers.length === 0 ? null : (
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {blockers.map((key) => (
                    <Button
                      key={key}
                      compact
                      label={`#${key}`}
                      tone="secondary"
                      onPress={() => setBlockerText(toggleBlockerKey(blockers, key, "").join(", "))}
                    />
                  ))}
                </View>
              )}
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(msg("Dependencies stay inside this project; the tracker refuses a cycle."))}
              </Text>
            </View>
            {canCreate ? null : (
              <Text fontSize={13} color={theme.muted} numberOfLines={0}>
                {m(msg("This device isn't allowed to file issues on that environment."))}
              </Text>
            )}
          </View>
        )}
        {error === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        )}
        <Button
          label={
            chosen === null ? m(msg("Close")) : busy ? m(msg("Creating…")) : m(msg("Create issue"))
          }
          disabled={chosen !== null && !ready}
          onPress={() => {
            if (chosen === null) navigation.goBack();
            else void submit();
          }}
        />
      </ScrollPage>
    </View>
  );
}
