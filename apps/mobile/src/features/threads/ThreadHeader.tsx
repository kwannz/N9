import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, EnvironmentId, ThreadId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";
import { effectiveProcessMode, processModeSettingsPatch } from "./processMode.logic";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
  readonly hasSubagents?: boolean;
  readonly onOpenAgentsInspector?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const threadId =
    props.gitControls.hasThread === false
      ? null
      : ThreadId.make(String(props.gitControls.threadId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const processMode = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    threadId !== null && config?.settings.workflowsEnabled === true
      ? effectiveProcessMode(config.settings, threadId)
      : null,
  );
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "process mode update",
    reportFailure: true,
  });
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const agentsVisible = props.inspectorMode === "agents" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = [];
  if (props.hasSubagents && props.onOpenAgentsInspector) {
    actions.push({
      accessibilityLabel: gt`Agents`,
      icon: "person.2",
      selected: agentsVisible,
      separateBackground: false,
      onPress: agentsVisible ? toggleAuxiliaryPane : props.onOpenAgentsInspector,
    });
  }
  if (props.hasThreadCwd) {
    actions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
        }
      },
    });
  }
  const setProcessMode = (enabled: boolean) => {
    if (
      threadId === null ||
      processMode === null ||
      !canUpdateSettings ||
      enabled === processMode
    ) {
      return;
    }
    void updateSettings({
      environmentId,
      input: { patch: processModeSettingsPatch(threadId, enabled) },
    });
  };
  const processModeMenu: AppBarMenu | null =
    processMode === null
      ? null
      : {
          title: gt`Process mode`,
          icon: "flowchart",
          items: [
            {
              id: "process-mode-on",
              title: gt`Automatic routing`,
              icon: "flowchart",
              selected: processMode,
              disabled: !canUpdateSettings,
              onPress: () => setProcessMode(true),
            },
            {
              id: "process-mode-off",
              title: gt`Ordinary chat`,
              icon: "flowchart",
              selected: !processMode,
              disabled: !canUpdateSettings,
              onPress: () => setProcessMode(false),
            },
          ],
        };
  const menus = [processModeMenu, gitMenu, terminalMenu].filter(
    (menu): menu is AppBarMenu => menu !== null,
  );

  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      groupsTrailingOnPhone
      hideBottomBorder
    />
  );
}
