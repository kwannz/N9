/**
 * 职责：本地 issue 新建界面：挑环境与项目、标题/描述、同项目 blocker key，提交后回列表。
 * 边界：只调用 issues.create 与项目/环境读模型；写权限由 create 的 permissionAtom 门控。
 * 核心不变量：无可写目标不渲染表单；blocker 恒去自环去重；成功后刷新列表再返回。
 */
import { useAtomValue } from "@effect/atom-react";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
} from "@n9tools/contracts";
import {
  initialCreateTarget,
  localCreateTargets,
  parseBlockerKeyText,
  toggleBlockerKey,
  type LocalCreateTarget,
} from "@n9tools/shared/issueDependencies";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { Menu } from "../../components/ui/Menu";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";
import { useProjects } from "../../state/entities";
import { issueEnvironment, refreshIssueLists } from "../../state/issues";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { issueCommandError } from "./issuePresentation";

/** A menu's trigger: no pressable of its own, so the native menu receives the tap. */
function MenuTrigger(props: { readonly label: string }) {
  return (
    <View className="flex-row items-center gap-1 rounded-full bg-subtle px-3 py-1.5">
      <Text className="min-w-0 text-xs font-t4-medium text-foreground-secondary" numberOfLines={1}>
        {props.label}
      </Text>
      <SymbolView name="chevron.down" size={9} tintColorClassName="accent-icon-muted" />
    </View>
  );
}

export type IssueCreateParams = {
  /** The environment and project the entry was made from, when the list was narrowed. */
  readonly environmentId?: string;
  readonly projectId?: string;
};

export function IssueCreateScreen({ route }: StaticScreenProps<IssueCreateParams>) {
  const params = route.params ?? {};
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments } = useWorkspaceState();
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const projects = useProjects();
  const connected = environments.filter(
    (environment) =>
      environment.connectionState === "connected" &&
      configs.get(environment.environmentId)?.environment.capabilities.issues === true,
  );
  const permitted = useEnvironmentsWithScope(connected, AuthSourceControlWriteScope);
  const targets = localCreateTargets({
    environments: connected.map((environment) => ({
      environmentId: String(environment.environmentId),
      label: environment.environmentLabel,
    })),
    permitted: new Set([...permitted].map((environmentId) => String(environmentId))),
    projects: projects.map((project) => ({
      environmentId: String(project.environmentId),
      projectId: String(project.id),
      title: project.title,
    })),
  });
  const initial = initialCreateTarget(targets, params);
  const [chosen, setChosen] = useState(initial);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [blockerText, setBlockerText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(
    issueEnvironment.create.permissionAtom(
      chosen === null ? null : EnvironmentId.make(chosen.environment.environmentId),
    ),
  );
  const blockers = parseBlockerKeyText(blockerText, "");
  const ready = chosen !== null && canCreate && title.trim().length > 0;

  const chooseEnvironment = (target: LocalCreateTarget) =>
    setChosen({
      environment: target.environment,
      project: target.projects[0]!,
    });
  const chooseProject = (projectId: string) => {
    if (chosen === null) return;
    const target = targets.find(
      (candidate) => candidate.environment.environmentId === chosen.environment.environmentId,
    );
    const project = target?.projects.find((candidate) => candidate.projectId === projectId);
    if (project !== undefined) setChosen({ environment: chosen.environment, project });
  };
  const submit = async () => {
    if (!ready || chosen === null || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const environmentId = chosen.environment.environmentId;
    const projectId = chosen.project.projectId;
    const result = await create({
      environmentId: EnvironmentId.make(environmentId),
      input: {
        projectId: ProjectId.make(projectId),
        tracker: IssueTrackerKind.make("local"),
        host: "local",
        scope: projectId,
        title: title.trim(),
        body,
        labels: [],
        assignees: [],
        ...(blockers.length > 0 ? { blockedBy: [...blockers] } : {}),
      },
    });
    inFlight.current = false;
    setBusy(false);
    const failure = issueCommandError(result, m);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refreshIssueLists(EnvironmentId.make(environmentId));
    navigation.goBack();
  };

  if (chosen === null) {
    return (
      <PullRequestSheetContent
        title={gt`New issue`}
        subtitle={gt`Local issues`}
        footer={
          <Button fullWidth tone="contrast" label={gt`Close`} onPress={() => navigation.goBack()} />
        }
      >
        <Text className="text-sm text-foreground-muted">
          {targets.length === 0
            ? gt`No environment here can file issues. Connect one, or check this device's permissions.`
            : gt`Pick an environment and project to file into.`}
        </Text>
      </PullRequestSheetContent>
    );
  }

  const environmentTarget = targets.find(
    (candidate) => candidate.environment.environmentId === chosen.environment.environmentId,
  );

  return (
    <PullRequestSheetContent
      busy={busy}
      title={gt`New issue`}
      subtitle={`${chosen.environment.label} · ${chosen.project.title}`}
      footer={
        <Button
          fullWidth
          tone="contrast"
          label={busy ? gt`Creating…` : gt`Create issue`}
          loading={busy}
          disabled={!ready}
          onPress={() => void submit()}
        />
      }
    >
      <View className="flex-row flex-wrap gap-2">
        <Menu
          title={gt`Environment`}
          actions={targets.map((target) => ({
            id: target.environment.environmentId,
            title: target.environment.label,
          }))}
          onPressAction={({ nativeEvent }) => {
            const target = targets.find(
              (candidate) => candidate.environment.environmentId === nativeEvent.event,
            );
            if (target !== undefined) chooseEnvironment(target);
          }}
        >
          <MenuTrigger label={chosen.environment.label} />
        </Menu>
        <Menu
          title={gt`Project`}
          actions={(environmentTarget?.projects ?? []).map((project) => ({
            id: project.projectId,
            title: project.title,
          }))}
          onPressAction={({ nativeEvent }) => chooseProject(nativeEvent.event)}
        >
          <MenuTrigger label={chosen.project.title} />
        </Menu>
      </View>
      <TextInput
        accessibilityLabel={gt`Issue title`}
        placeholder={gt({ context: "issue title field" })`Title`}
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={1024}
        value={title}
        onChangeText={setTitle}
        className="min-h-12 rounded-[20px] bg-grouped-card px-4 text-base text-foreground"
      />
      <TextInput
        accessibilityLabel={gt`Issue description`}
        placeholder={gt`Write in Markdown…`}
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={65_536}
        multiline
        value={body}
        onChangeText={setBody}
        className="min-h-32 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
        style={{ textAlignVertical: "top" }}
      />
      <View className="gap-2">
        <Text className="text-xs font-t4-medium text-foreground-secondary">
          {gt`Blocked by (optional)`}
        </Text>
        <TextInput
          accessibilityLabel={gt`Blocked by issue keys`}
          placeholder={gt`Keys in this project, like #12, #15`}
          placeholderTextColorClassName="accent-foreground-muted"
          maxLength={1024}
          value={blockerText}
          onChangeText={setBlockerText}
          className="min-h-10 rounded-[20px] bg-grouped-card px-4 text-base text-foreground"
        />
        {blockers.length === 0 ? null : (
          <View className="flex-row flex-wrap gap-2">
            {blockers.map((key) => (
              <Chip
                key={key}
                label={`#${key}`}
                size="small"
                accessibilityLabel={gt`Remove blocker ${{ key }}`}
                onPress={() => setBlockerText(toggleBlockerKey(blockers, key, "").join(", "))}
              />
            ))}
          </View>
        )}
        <Text className="text-xs text-foreground-muted">
          {gt`Dependencies stay inside this project; the tracker refuses a cycle.`}
        </Text>
      </View>
      {canCreate ? null : (
        <Text className="text-xs text-foreground-muted">
          {gt`This device isn't allowed to file issues on that environment.`}
        </Text>
      )}
      {error === null ? null : (
        <Text selectable className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </PullRequestSheetContent>
  );
}
