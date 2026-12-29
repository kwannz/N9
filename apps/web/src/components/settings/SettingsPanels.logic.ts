import type {
  BackgroundActivityProfile,
  BackgroundActivitySettings,
  ClientSettings,
  ClientSettingsPatch,
  ProviderInstanceConfig,
  PreviewViewportSetting,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
  SidebarProjectGroupingMode,
  SnoozePresetSetting,
  UnifiedSettings,
} from "@n9tools/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@n9tools/contracts/settings";
import { snoozePresetId } from "@n9tools/client-runtime/state/thread-settled";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@n9tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import { msg } from "gt-react";

import { DEFAULT_RESIZE_IMAGE_ATTACHMENTS } from "../../hooks/useResizeImageAttachments";
import { m, type MessageResolver } from "../../i18n/messages";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
} from "../chat/threadDetailsItems";
import { isDefaultSidebarRowLayout, resolveSidebarRowLayout } from "../sidebar/sidebarRowLayout";

export function isProjectGroupingEnabled(mode: SidebarProjectGroupingMode): boolean {
  return mode !== "separate";
}

export function projectGroupingModeFromToggle(
  enabled: boolean,
  lastEnabledMode: SidebarProjectGroupingMode = "repository",
): SidebarProjectGroupingMode {
  if (!enabled) return "separate";
  return lastEnabledMode === "repository_path" ? "repository_path" : "repository";
}

const LAST_ENABLED_PROJECT_GROUPING_MODE_KEY = "n9code:last-enabled-project-grouping-mode";

export function readLastEnabledProjectGroupingMode(): SidebarProjectGroupingMode {
  try {
    return localStorage.getItem(LAST_ENABLED_PROJECT_GROUPING_MODE_KEY) === "repository_path"
      ? "repository_path"
      : "repository";
  } catch {
    return "repository";
  }
}

export function rememberEnabledProjectGroupingMode(mode: SidebarProjectGroupingMode): void {
  if (mode === "separate") return;
  try {
    localStorage.setItem(LAST_ENABLED_PROJECT_GROUPING_MODE_KEY, mode);
  } catch {}
}

function hasChangedBackgroundActivitySettings(
  settings: Pick<
    UnifiedSettings,
    | "backgroundActivity"
    | "backgroundActivityProfile"
    | "automaticGitFetchInterval"
    | "providerHealthRefreshInterval"
  >,
): boolean {
  return (
    !Equal.equals(settings.backgroundActivity, DEFAULT_UNIFIED_SETTINGS.backgroundActivity) ||
    settings.backgroundActivityProfile !== DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile ||
    !Equal.equals(
      settings.automaticGitFetchInterval,
      DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
    ) ||
    !Equal.equals(
      settings.providerHealthRefreshInterval,
      DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
    )
  );
}

type TypographySettings = Pick<
  UnifiedSettings,
  | "fontFamilySans"
  | "fontFamilyComposer"
  | "fontFamilyCode"
  | "fontFamilyTerminal"
  | "fontSizeInterface"
  | "fontSizePrompt"
  | "fontSizeCode"
  | "fontSizeTerminal"
  | "fontSmoothing"
>;

function getChangedTypographySettingLabels(
  settings: TypographySettings,
  resolve: MessageResolver = m,
): string[] {
  return [
    ...(settings.fontFamilySans !== DEFAULT_UNIFIED_SETTINGS.fontFamilySans ||
    settings.fontSizeInterface !== DEFAULT_UNIFIED_SETTINGS.fontSizeInterface
      ? [resolve(msg("Interface font"))]
      : []),
    ...(settings.fontFamilyComposer !== DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer ||
    settings.fontSizePrompt !== DEFAULT_UNIFIED_SETTINGS.fontSizePrompt
      ? [resolve(msg("Prompt font"))]
      : []),
    ...(settings.fontFamilyCode !== DEFAULT_UNIFIED_SETTINGS.fontFamilyCode ||
    settings.fontSizeCode !== DEFAULT_UNIFIED_SETTINGS.fontSizeCode
      ? [resolve(msg("Code font"))]
      : []),
    ...(settings.fontFamilyTerminal !== DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal ||
    settings.fontSizeTerminal !== DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal
      ? [resolve(msg("Terminal font"))]
      : []),
    ...(settings.fontSmoothing !== DEFAULT_UNIFIED_SETTINGS.fontSmoothing
      ? [resolve(msg("Font smoothing"))]
      : []),
  ];
}

type BrowserDefaultSettings = Pick<
  UnifiedSettings,
  | "browserDefaultViewport"
  | "browserDefaultZoomFactor"
  | "browserDefaultAppearance"
  | "browserRecordingFrameRate"
  | "browserRecordingShowKeyPresses"
  | "browserRecordingShowMousePresses"
  | "browserLinkTarget"
  | "browserSearchEngine"
  | "browserCustomSearchUrl"
  | "browserAutoShowFloatingPreview"
  | "pullRequestLinksOpenInApp"
>;

function isSamePreviewViewport(
  left: PreviewViewportSetting,
  right: PreviewViewportSetting,
): boolean {
  if (left._tag !== right._tag) return false;
  if (left._tag === "fill" || right._tag === "fill") return true;
  if (left.width !== right.width || left.height !== right.height) return false;
  return left._tag === "preset" && right._tag === "preset"
    ? left.presetId === right.presetId
    : true;
}

function getChangedBrowserSettingLabels(
  settings: BrowserDefaultSettings,
  resolve: MessageResolver = m,
): string[] {
  return [
    ...(isSamePreviewViewport(
      settings.browserDefaultViewport,
      DEFAULT_UNIFIED_SETTINGS.browserDefaultViewport,
    )
      ? []
      : [resolve(msg("Browser viewport"))]),
    ...(settings.browserDefaultZoomFactor !== DEFAULT_UNIFIED_SETTINGS.browserDefaultZoomFactor
      ? [resolve(msg("Browser zoom"))]
      : []),
    ...(settings.browserDefaultAppearance !== DEFAULT_UNIFIED_SETTINGS.browserDefaultAppearance
      ? [resolve(msg("Browser appearance"))]
      : []),
    ...(settings.browserRecordingFrameRate !== DEFAULT_UNIFIED_SETTINGS.browserRecordingFrameRate
      ? [resolve(msg("Recording frame rate"))]
      : []),
    ...(settings.browserRecordingShowKeyPresses ? [resolve(msg("Recording key presses"))] : []),
    ...(settings.browserRecordingShowMousePresses ? [resolve(msg("Recording mouse presses"))] : []),
    ...(settings.browserLinkTarget !== DEFAULT_UNIFIED_SETTINGS.browserLinkTarget
      ? [resolve(msg("Open links in"))]
      : []),
    ...(settings.browserSearchEngine !== DEFAULT_UNIFIED_SETTINGS.browserSearchEngine ||
    settings.browserCustomSearchUrl !== DEFAULT_UNIFIED_SETTINGS.browserCustomSearchUrl
      ? [resolve(msg("Search engine"))]
      : []),
    ...(settings.browserAutoShowFloatingPreview !==
    DEFAULT_UNIFIED_SETTINGS.browserAutoShowFloatingPreview
      ? [resolve(msg("Floating preview"))]
      : []),
    ...(settings.pullRequestLinksOpenInApp !== DEFAULT_UNIFIED_SETTINGS.pullRequestLinksOpenInApp
      ? [resolve(msg("Open pull requests in N9"))]
      : []),
  ];
}

function sameSnoozePresetIds(
  left: ReadonlyArray<SnoozePresetSetting>,
  right: ReadonlyArray<SnoozePresetSetting>,
): boolean {
  const ids = (presets: ReadonlyArray<SnoozePresetSetting>) =>
    presets.map(snoozePresetId).toSorted();
  return Equal.equals(ids(left), ids(right));
}

/** Local device defaults only; never includes server-scoped environment settings. */
export const DEVICE_DEFAULT_SETTINGS_PATCH: ClientSettingsPatch = {
  appearanceContrast: DEFAULT_CLIENT_SETTINGS.appearanceContrast,
  diffColorScheme: DEFAULT_CLIENT_SETTINGS.diffColorScheme,
  chatWidth: DEFAULT_CLIENT_SETTINGS.chatWidth,
  htmlPreviewWidth: DEFAULT_CLIENT_SETTINGS.htmlPreviewWidth,
  effortDisplay: DEFAULT_CLIENT_SETTINGS.effortDisplay,
  mathRenderingEnabled: DEFAULT_CLIENT_SETTINGS.mathRenderingEnabled,
  language: DEFAULT_CLIENT_SETTINGS.language,
  usageLimitsShowUsed: DEFAULT_CLIENT_SETTINGS.usageLimitsShowUsed,
  timestampFormat: DEFAULT_CLIENT_SETTINGS.timestampFormat,
  notificationMode: DEFAULT_CLIENT_SETTINGS.notificationMode,
  inAppNotificationsEnabled: DEFAULT_CLIENT_SETTINGS.inAppNotificationsEnabled,
  wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
  persistComposerContextStrip: DEFAULT_CLIENT_SETTINGS.persistComposerContextStrip,
  diffFilesCollapsed: DEFAULT_CLIENT_SETTINGS.diffFilesCollapsed,
  diffIgnoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  diffLayout: DEFAULT_CLIENT_SETTINGS.diffLayout,
  proactivePanelsEnabled: DEFAULT_CLIENT_SETTINGS.proactivePanelsEnabled,
  showSkillsInSlashMenu: DEFAULT_CLIENT_SETTINGS.showSkillsInSlashMenu,
  composerRichTextEnabled: DEFAULT_CLIENT_SETTINGS.composerRichTextEnabled,
  sendShortcut: DEFAULT_CLIENT_SETTINGS.sendShortcut,
  followUpBehavior: DEFAULT_CLIENT_SETTINGS.followUpBehavior,
  sideThreadOpenTarget: DEFAULT_CLIENT_SETTINGS.sideThreadOpenTarget,
  toolCallVisibility: DEFAULT_CLIENT_SETTINGS.toolCallVisibility,
  screenReaderAnnouncements: DEFAULT_CLIENT_SETTINGS.screenReaderAnnouncements,
  screenReaderWindowTitle: DEFAULT_CLIENT_SETTINGS.screenReaderWindowTitle,
  environmentIdentificationMode: DEFAULT_CLIENT_SETTINGS.environmentIdentificationMode,
  glassOpacity: DEFAULT_CLIENT_SETTINGS.glassOpacity,
  panelAnimationDurationMs: DEFAULT_CLIENT_SETTINGS.panelAnimationDurationMs,
  sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
  sidebarProjectSortOrder: DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder,
  sidebarWorkingShelfEnabled: DEFAULT_CLIENT_SETTINGS.sidebarWorkingShelfEnabled,
  sidebarGroupByProject: DEFAULT_CLIENT_SETTINGS.sidebarGroupByProject,
  boringSidebarMultilineRows: DEFAULT_CLIENT_SETTINGS.boringSidebarMultilineRows,
  sidebarShowEmptyProjects: DEFAULT_CLIENT_SETTINGS.sidebarShowEmptyProjects,
  confirmThreadArchive: DEFAULT_CLIENT_SETTINGS.confirmThreadArchive,
  confirmTerminalClose: DEFAULT_CLIENT_SETTINGS.confirmTerminalClose,
  confirmThreadDelete: DEFAULT_CLIENT_SETTINGS.confirmThreadDelete,
  confirmThreadUnpin: DEFAULT_CLIENT_SETTINGS.confirmThreadUnpin,
  confirmQuit: DEFAULT_CLIENT_SETTINGS.confirmQuit,
  sidebarRowLayout: DEFAULT_CLIENT_SETTINGS.sidebarRowLayout,
  ...RESET_THREAD_DETAILS_ITEMS,
  fontFamilySans: DEFAULT_CLIENT_SETTINGS.fontFamilySans,
  fontFamilyComposer: DEFAULT_CLIENT_SETTINGS.fontFamilyComposer,
  fontFamilyCode: DEFAULT_CLIENT_SETTINGS.fontFamilyCode,
  fontFamilyTerminal: DEFAULT_CLIENT_SETTINGS.fontFamilyTerminal,
  fontSizeInterface: DEFAULT_CLIENT_SETTINGS.fontSizeInterface,
  fontSizePrompt: DEFAULT_CLIENT_SETTINGS.fontSizePrompt,
  fontSizeCode: DEFAULT_CLIENT_SETTINGS.fontSizeCode,
  fontSizeTerminal: DEFAULT_CLIENT_SETTINGS.fontSizeTerminal,
  fontSmoothing: DEFAULT_CLIENT_SETTINGS.fontSmoothing,
  browserDefaultViewport: DEFAULT_CLIENT_SETTINGS.browserDefaultViewport,
  browserDefaultZoomFactor: DEFAULT_CLIENT_SETTINGS.browserDefaultZoomFactor,
  browserDefaultAppearance: DEFAULT_CLIENT_SETTINGS.browserDefaultAppearance,
  browserRecordingFrameRate: DEFAULT_CLIENT_SETTINGS.browserRecordingFrameRate,
  browserRecordingShowKeyPresses: DEFAULT_CLIENT_SETTINGS.browserRecordingShowKeyPresses,
  browserRecordingShowMousePresses: DEFAULT_CLIENT_SETTINGS.browserRecordingShowMousePresses,
  browserLinkTarget: DEFAULT_CLIENT_SETTINGS.browserLinkTarget,
  browserSearchEngine: DEFAULT_CLIENT_SETTINGS.browserSearchEngine,
  browserCustomSearchUrl: DEFAULT_CLIENT_SETTINGS.browserCustomSearchUrl,
  browserAutoShowFloatingPreview: DEFAULT_CLIENT_SETTINGS.browserAutoShowFloatingPreview,
  pullRequestLinksOpenInApp: DEFAULT_CLIENT_SETTINGS.pullRequestLinksOpenInApp,
};

/** Server-scoped defaults reset by Maintenance's per-environment reset action. */
export const SERVER_ENVIRONMENT_DEFAULT_SETTINGS_PATCH: ServerSettingsPatch = {
  sidebarAutoSettleAfterDays: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays,
  sidebarAutoSettleKeepPullRequests: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleKeepPullRequests,
  sidebarAutoSettleOnMerge: DEFAULT_SERVER_SETTINGS.sidebarAutoSettleOnMerge,
  autoResumeLimitedThreads: DEFAULT_SERVER_SETTINGS.autoResumeLimitedThreads,
  snoozeLimitedThreads: DEFAULT_SERVER_SETTINGS.snoozeLimitedThreads,
  snoozePresets: DEFAULT_SERVER_SETTINGS.snoozePresets,
  responseStreamingMode: DEFAULT_SERVER_SETTINGS.responseStreamingMode,
  enableProviderUpdateChecks: DEFAULT_SERVER_SETTINGS.enableProviderUpdateChecks,
  automaticProviderUpdates: DEFAULT_SERVER_SETTINGS.automaticProviderUpdates,
  continueThreadsAfterServerUpdate: DEFAULT_SERVER_SETTINGS.continueThreadsAfterServerUpdate,
  backgroundActivity: DEFAULT_SERVER_SETTINGS.backgroundActivity,
  keepAwakeWhileAgentsWork: DEFAULT_SERVER_SETTINGS.keepAwakeWhileAgentsWork,
  backgroundActivityProfile: DEFAULT_SERVER_SETTINGS.backgroundActivityProfile,
  automaticGitFetchInterval: DEFAULT_SERVER_SETTINGS.automaticGitFetchInterval,
  providerHealthRefreshInterval: DEFAULT_SERVER_SETTINGS.providerHealthRefreshInterval,
  defaultThreadEnvMode: DEFAULT_SERVER_SETTINGS.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: DEFAULT_SERVER_SETTINGS.newWorktreesStartFromOrigin,
  addProjectBaseDirectory: DEFAULT_SERVER_SETTINGS.addProjectBaseDirectory,
  ghqCloneLayout: DEFAULT_SERVER_SETTINGS.ghqCloneLayout,
  textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
  threadTitleInstructions: DEFAULT_SERVER_SETTINGS.threadTitleInstructions,
  enableAgentBrowserAccess: DEFAULT_SERVER_SETTINGS.enableAgentBrowserAccess,
  enableAgentComputerUse: DEFAULT_SERVER_SETTINGS.enableAgentComputerUse,
};

export function getChangedDeviceSettingLabels(
  input: {
    readonly settings: ClientSettings;
    readonly hiddenNavigationEntries: ReadonlyArray<string>;
    readonly resizeImageAttachments: boolean;
    readonly roomsEnabled: boolean;
    readonly theme: string;
    readonly followSystem: boolean;
    readonly themeHalves: unknown;
  },
  resolve: MessageResolver = m,
): string[] {
  const { settings } = input;
  return [
    ...(input.hiddenNavigationEntries.length > 0 ? [resolve(msg("Navigation entries"))] : []),
    ...(!input.roomsEnabled ? [resolve(msg("Rooms"))] : []),
    ...(input.theme !== "system" ? [resolve(msg("Theme"))] : []),
    ...(!input.followSystem ? [resolve(msg("Follow system"))] : []),
    ...(input.themeHalves !== null ? [resolve(msg("Theme mix"))] : []),
    ...(settings.appearanceContrast !== DEFAULT_CLIENT_SETTINGS.appearanceContrast
      ? [resolve(msg("Contrast"))]
      : []),
    ...(settings.glassOpacity !== DEFAULT_CLIENT_SETTINGS.glassOpacity
      ? [resolve(msg("Glass opacity"))]
      : []),
    ...(settings.diffColorScheme !== DEFAULT_CLIENT_SETTINGS.diffColorScheme
      ? [resolve(msg("Diff colors"))]
      : []),
    ...(settings.chatWidth !== DEFAULT_CLIENT_SETTINGS.chatWidth
      ? [resolve(msg("Chat width"))]
      : []),
    ...(settings.htmlPreviewWidth !== DEFAULT_CLIENT_SETTINGS.htmlPreviewWidth
      ? [resolve(msg("HTML preview width"))]
      : []),
    ...(settings.effortDisplay !== DEFAULT_CLIENT_SETTINGS.effortDisplay
      ? [resolve(msg("Effort display"))]
      : []),
    ...(settings.mathRenderingEnabled !== DEFAULT_CLIENT_SETTINGS.mathRenderingEnabled
      ? [resolve(msg("Render math"))]
      : []),
    ...(settings.panelAnimationDurationMs !== DEFAULT_CLIENT_SETTINGS.panelAnimationDurationMs
      ? [resolve(msg("Panel animations"))]
      : []),
    ...(settings.environmentIdentificationMode !==
    DEFAULT_CLIENT_SETTINGS.environmentIdentificationMode
      ? [resolve(msg("Environment identification"))]
      : []),
    ...(settings.language !== DEFAULT_CLIENT_SETTINGS.language ? [resolve(msg("Language"))] : []),
    ...(settings.usageLimitsShowUsed ? [resolve(msg("Show usage consumed"))] : []),
    ...(settings.timestampFormat !== DEFAULT_CLIENT_SETTINGS.timestampFormat
      ? [resolve(msg("Time format"))]
      : []),
    ...(settings.notificationMode !== DEFAULT_CLIENT_SETTINGS.notificationMode
      ? [resolve(msg("Thread notifications"))]
      : []),
    ...(settings.inAppNotificationsEnabled !== DEFAULT_CLIENT_SETTINGS.inAppNotificationsEnabled
      ? [resolve(msg("In-app notifications"))]
      : []),
    ...(settings.sidebarProjectGroupingMode !== DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode
      ? [resolve(msg("Project grouping"))]
      : []),
    ...(settings.sidebarProjectSortOrder !== DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder
      ? [resolve(msg("Project order"))]
      : []),
    ...(settings.sidebarWorkingShelfEnabled !== DEFAULT_CLIENT_SETTINGS.sidebarWorkingShelfEnabled
      ? [resolve(msg("Working section"))]
      : []),
    ...(settings.sidebarGroupByProject !== DEFAULT_CLIENT_SETTINGS.sidebarGroupByProject
      ? [resolve(msg("Group by project"))]
      : []),
    ...(settings.boringSidebarMultilineRows !== DEFAULT_CLIENT_SETTINGS.boringSidebarMultilineRows
      ? [resolve(msg("Two-line folder rows"))]
      : []),
    ...(settings.sidebarShowEmptyProjects !== DEFAULT_CLIENT_SETTINGS.sidebarShowEmptyProjects
      ? [resolve(msg("Show empty projects"))]
      : []),
    ...(settings.wordWrap !== DEFAULT_CLIENT_SETTINGS.wordWrap ? [resolve(msg("Word wrap"))] : []),
    ...(settings.persistComposerContextStrip !== DEFAULT_CLIENT_SETTINGS.persistComposerContextStrip
      ? [resolve(msg("Composer context"))]
      : []),
    ...getChangedTypographySettingLabels(settings, resolve),
    ...(!isDefaultSidebarRowLayout(resolveSidebarRowLayout(settings.sidebarRowLayout))
      ? [resolve(msg("Sidebar thread rows"))]
      : []),
    ...(!isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(settings)) ||
    !isDefaultThreadDetailsOrder(resolveThreadDetailsOrder(settings))
      ? [resolve(msg("Thread details"))]
      : []),
    ...(settings.diffFilesCollapsed !== DEFAULT_CLIENT_SETTINGS.diffFilesCollapsed
      ? [resolve(msg("Default diff file state"))]
      : []),
    ...(settings.diffIgnoreWhitespace !== DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace
      ? [resolve(msg("Diff whitespace changes"))]
      : []),
    ...(settings.diffLayout !== DEFAULT_CLIENT_SETTINGS.diffLayout
      ? [resolve(msg("Diff layout"))]
      : []),
    ...(settings.proactivePanelsEnabled !== DEFAULT_CLIENT_SETTINGS.proactivePanelsEnabled
      ? [resolve(msg("Open subagents, pull requests, and changes panels proactively"))]
      : []),
    ...(settings.showSkillsInSlashMenu !== DEFAULT_CLIENT_SETTINGS.showSkillsInSlashMenu
      ? [resolve(msg("Show skills in slash menu"))]
      : []),
    ...(settings.composerRichTextEnabled !== DEFAULT_CLIENT_SETTINGS.composerRichTextEnabled
      ? [resolve(msg("Rich text composer"))]
      : []),
    ...(settings.sendShortcut !== DEFAULT_CLIENT_SETTINGS.sendShortcut
      ? [resolve(msg("Send shortcut"))]
      : []),
    ...(input.resizeImageAttachments !== DEFAULT_RESIZE_IMAGE_ATTACHMENTS
      ? [resolve(msg("Resize image attachments"))]
      : []),
    ...(settings.followUpBehavior !== DEFAULT_CLIENT_SETTINGS.followUpBehavior
      ? [resolve(msg("Follow-up behavior"))]
      : []),
    ...(settings.sideThreadOpenTarget !== DEFAULT_CLIENT_SETTINGS.sideThreadOpenTarget
      ? [resolve(msg("Open subagents and side chats in"))]
      : []),
    ...(settings.toolCallVisibility !== DEFAULT_CLIENT_SETTINGS.toolCallVisibility
      ? [resolve(msg("Tool calls in chat"))]
      : []),
    ...(settings.screenReaderAnnouncements !== DEFAULT_CLIENT_SETTINGS.screenReaderAnnouncements
      ? [resolve(msg("Screen reader announcements"))]
      : []),
    ...(settings.screenReaderWindowTitle !== DEFAULT_CLIENT_SETTINGS.screenReaderWindowTitle
      ? [resolve(msg("Screen reader window title"))]
      : []),
    ...(settings.confirmThreadUnpin !== DEFAULT_CLIENT_SETTINGS.confirmThreadUnpin
      ? [resolve(msg("Unpin confirmation"))]
      : []),
    ...(settings.confirmThreadArchive !== DEFAULT_CLIENT_SETTINGS.confirmThreadArchive
      ? [resolve(msg("Archive confirmation"))]
      : []),
    ...(settings.confirmTerminalClose !== DEFAULT_CLIENT_SETTINGS.confirmTerminalClose
      ? [resolve(msg("Terminal close confirmation"))]
      : []),
    ...(settings.confirmThreadDelete !== DEFAULT_CLIENT_SETTINGS.confirmThreadDelete
      ? [resolve(msg("Delete confirmation"))]
      : []),
    ...(settings.confirmQuit !== DEFAULT_CLIENT_SETTINGS.confirmQuit
      ? [resolve(msg("Quit shortcut"))]
      : []),
    ...getChangedBrowserSettingLabels(settings, resolve),
  ];
}

export function getChangedServerEnvironmentSettingLabels(
  settings: ServerSettings,
  resolve: MessageResolver = m,
): string[] {
  const isTextGenerationModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_SERVER_SETTINGS.textGenerationModelSelection ?? null,
  );
  const isBackgroundActivityDirty = hasChangedBackgroundActivitySettings(settings);

  return [
    ...(settings.sidebarAutoSettleAfterDays !== DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays
      ? [resolve(msg("Auto-settle inactive threads"))]
      : []),
    ...(settings.sidebarAutoSettleKeepPullRequests !==
    DEFAULT_SERVER_SETTINGS.sidebarAutoSettleKeepPullRequests
      ? [resolve(msg("Keep threads with a PR"))]
      : []),
    ...(settings.sidebarAutoSettleOnMerge !== DEFAULT_SERVER_SETTINGS.sidebarAutoSettleOnMerge
      ? [resolve(msg("Auto-settle merged threads"))]
      : []),
    ...(settings.autoResumeLimitedThreads !== DEFAULT_SERVER_SETTINGS.autoResumeLimitedThreads
      ? [resolve(msg("Resume after usage limits"))]
      : []),
    ...(settings.snoozeLimitedThreads !== DEFAULT_SERVER_SETTINGS.snoozeLimitedThreads
      ? [resolve(msg("Snooze until limits reset"))]
      : []),
    ...(!sameSnoozePresetIds(settings.snoozePresets, DEFAULT_SERVER_SETTINGS.snoozePresets)
      ? [resolve(msg("Snooze options"))]
      : []),
    ...(settings.responseStreamingMode !== DEFAULT_SERVER_SETTINGS.responseStreamingMode
      ? [resolve(msg("Response streaming"))]
      : []),
    ...(settings.enableProviderUpdateChecks !== DEFAULT_SERVER_SETTINGS.enableProviderUpdateChecks
      ? [resolve(msg("Provider update checks"))]
      : []),
    ...(settings.automaticProviderUpdates !== DEFAULT_SERVER_SETTINGS.automaticProviderUpdates
      ? [resolve(msg("Update providers automatically"))]
      : []),
    ...(settings.continueThreadsAfterServerUpdate !==
    DEFAULT_SERVER_SETTINGS.continueThreadsAfterServerUpdate
      ? [resolve(msg("Continue threads after restarts"))]
      : []),
    ...(isBackgroundActivityDirty ? [resolve(msg("Background activity"))] : []),
    ...(settings.keepAwakeWhileAgentsWork !== DEFAULT_SERVER_SETTINGS.keepAwakeWhileAgentsWork
      ? [resolve(msg("Keep awake while agents work"))]
      : []),
    ...(settings.defaultThreadEnvMode !== DEFAULT_SERVER_SETTINGS.defaultThreadEnvMode
      ? [resolve(msg("New thread mode"))]
      : []),
    ...(settings.newWorktreesStartFromOrigin !== DEFAULT_SERVER_SETTINGS.newWorktreesStartFromOrigin
      ? [resolve(msg("New worktrees start from remote"))]
      : []),
    ...(settings.addProjectBaseDirectory !== DEFAULT_SERVER_SETTINGS.addProjectBaseDirectory
      ? [resolve(msg("Add project base directory"))]
      : []),
    ...(settings.ghqCloneLayout !== DEFAULT_SERVER_SETTINGS.ghqCloneLayout
      ? [resolve(msg("Clone into host folders"))]
      : []),
    ...(isTextGenerationModelDirty ? [resolve(msg("Text generation model"))] : []),
    ...(settings.threadTitleInstructions !== DEFAULT_SERVER_SETTINGS.threadTitleInstructions
      ? [resolve(msg("Thread title instructions"))]
      : []),
    ...(settings.enableAgentBrowserAccess !== DEFAULT_SERVER_SETTINGS.enableAgentBrowserAccess
      ? [resolve(msg("Agent browser access"))]
      : []),
    ...(settings.enableAgentComputerUse !== DEFAULT_SERVER_SETTINGS.enableAgentComputerUse
      ? [resolve(msg("Agent computer use"))]
      : []),
  ];
}

export function resolveBackgroundActivityProfileOption(
  settings: ServerSettings,
): BackgroundActivityProfile | "advanced" {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const normalized = normalizeBackgroundActivitySettings({
    schemaVersion: 1,
    profile: "custom",
    baseProfile: resolved.profile,
    overrides: {
      automaticGitFetchInterval: resolved.automaticGitFetchInterval,
      providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
      hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
      hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
      pauseWhenHostLocked: resolved.pauseWhenHostLocked,
      pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
      pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
      pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    },
  });
  return normalized.profile === "custom" ? "advanced" : normalized.profile;
}

export function backgroundActivitySharedPolicySettings(
  settings: ServerSettings,
  profile: BackgroundActivityProfile,
): BackgroundActivitySettings {
  const normalized = normalizeServerBackgroundActivitySettings(settings);
  return {
    schemaVersion: 1,
    profile: "custom",
    baseProfile: profile,
    overrides: normalized.profile === "custom" ? normalized.overrides : {},
  };
}

export function buildProviderInstanceUpdatePatch(input: {
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly textGenerationModelSelection?:
    | ServerSettings["textGenerationModelSelection"]
    | undefined;
}): Partial<UnifiedSettings> {
  return {
    providerInstances: {
      ...input.settings.providerInstances,
      [input.instanceId]: input.instance,
    },
    ...(input.textGenerationModelSelection !== undefined
      ? { textGenerationModelSelection: input.textGenerationModelSelection }
      : {}),
  };
}

export const PROVIDER_HEALTH_INTERVAL_STEP_SECONDS = 30;

type BackgroundActivityOverridePatch = Partial<{
  [K in keyof BackgroundActivitySettings["overrides"]]:
    | BackgroundActivitySettings["overrides"][K]
    | undefined;
}>;

export function durationToSeconds(duration: Duration.Duration): number {
  return Math.round(Duration.toMillis(duration) / 1_000);
}

export function normalizeIntervalSeconds(value: number | null, minimum = 0): number {
  if (value === null || !Number.isFinite(value)) {
    return minimum;
  }
  return Math.max(minimum, Math.round(value));
}

export function backgroundActivityOverrideSettings(
  current: BackgroundActivitySettings,
  resolved: ReturnType<typeof resolveServerBackgroundActivitySettings>,
  overrides: BackgroundActivityOverridePatch,
) {
  const nextOverrides: BackgroundActivityOverridePatch = {
    automaticGitFetchInterval: resolved.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
    hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
    hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
    pauseWhenHostLocked: resolved.pauseWhenHostLocked,
    pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
    pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
    pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    ...overrides,
  };
  for (const [key, value] of Object.entries(nextOverrides)) {
    if (value === undefined) {
      delete nextOverrides[key as keyof typeof nextOverrides];
    }
  }
  return {
    backgroundActivity: {
      schemaVersion: 1 as const,
      profile: "custom" as const,
      baseProfile: getBackgroundActivityBaseProfile(current),
      overrides: nextOverrides as BackgroundActivitySettings["overrides"],
    },
  };
}

/**
 * Saving a shorter age settles threads at once, so typing stays in `draft` until the edit is
 * finished. `pending` is the submission in flight; `saved` is the only value a draft falls back to.
 */
export interface AutoSettleDaysField {
  readonly saved: number;
  readonly draft: string;
  readonly dirty: boolean;
  readonly pending: number | null;
  readonly revision: number;
}

export function autoSettleDaysField(saved: number): AutoSettleDaysField {
  return { saved, draft: String(saved), dirty: false, pending: null, revision: 0 };
}

export function syncAutoSettleDaysField(
  field: AutoSettleDaysField,
  saved: number,
): AutoSettleDaysField {
  // An earlier save can be confirmed while a later one is still in flight.
  const pending = field.pending === saved ? null : field.pending;
  if (field.saved === saved && pending === field.pending) return field;
  return {
    ...field,
    saved,
    pending,
    draft: field.dirty ? field.draft : String(pending ?? saved),
  };
}

export function editAutoSettleDaysField(
  field: AutoSettleDaysField,
  draft: string,
): AutoSettleDaysField {
  return { ...field, draft, dirty: true };
}

export function cancelAutoSettleDaysField(field: AutoSettleDaysField): AutoSettleDaysField {
  return { ...field, draft: String(field.pending ?? field.saved), dirty: false };
}

export function commitAutoSettleDaysField(field: AutoSettleDaysField): {
  readonly field: AutoSettleDaysField;
  readonly submit: number | null;
} {
  const current = field.pending ?? field.saved;
  const days = field.draft.trim() === "" ? Number.NaN : Number(field.draft);
  if (
    !Number.isInteger(days) ||
    days < MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS ||
    days > MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS
  ) {
    return { field: { ...field, draft: String(current), dirty: false }, submit: null };
  }
  const settled = { ...field, draft: String(days), dirty: false };
  // An edit ending on the saved value is sent again: a save can land on the shown environment
  // and fail on another, and retyping the number is how it is retried.
  if (!field.dirty || days === field.pending) return { field: settled, submit: null };
  return { field: { ...settled, pending: days, revision: field.revision + 1 }, submit: days };
}

export function failAutoSettleDaysField(
  field: AutoSettleDaysField,
  revision: number,
): AutoSettleDaysField {
  if (field.revision !== revision) return field;
  return { ...field, pending: null, draft: field.dirty ? field.draft : String(field.saved) };
}
