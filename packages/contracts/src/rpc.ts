// 职责：定义 WebSocket RPC 契约方法、负载/结果 Schema、错误联合与 RPC 组。
// 边界：只包含线协议 Schema 与类型，不包含运行时业务实现。
// 不变量：新增方法必须登记到对应 RPC 组并保持向后兼容的可选字段语义。
import {
  OrchestrationV2SearchThreadError,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2SearchThreadsResult,
} from "./orchestrationV2.ts";
import { OrchestrationDispatchCommandError } from "./orchestrationDispatch.ts";
import {
  DISPATCH_WS_METHODS,
  DispatchAcceptInput,
  DispatchAnswerInput,
  DispatchBindInput,
  DispatchCancelInput,
  DispatchCloseInput,
  DispatchError,
  DispatchFollowUpInput,
  DispatchInputAdminInput,
  DispatchInputsInput,
  DispatchInputsResult,
  DispatchLaunchInput,
  DispatchMergeInput,
  DispatchReceiptsInput,
  DispatchReceiptsResult,
  DispatchShowInput,
  DispatchShowResult,
  DispatchSignalInput,
  DispatchStopInput,
  DispatchWaitInput,
} from "./dispatch.ts";
import {
  BotId,
  RoomAcceptPendingInput,
  RoomAddMemberInput,
  RoomBindProjectInput,
  RoomBindProjectResult,
  RoomBot,
  RoomBotNote,
  RoomCreateBotInput,
  RoomCreateInput,
  RoomError,
  RoomFolderInput,
  RoomGetInput,
  RoomId,
  RoomListBotsResult,
  RoomListResult,
  RoomMemberId,
  RoomPin,
  RoomPostMessageInput,
  RoomPostMessageResult,
  RoomRemoveMemberInput,
  RoomResumeInput,
  RoomStopInput,
  RoomArchiveInput,
  RoomDeleteInput,
  RoomDeleteResult,
  RoomSummary,
  RoomSummonInput,
  RoomSummonResult,
  RoomTimeline,
  RoomTimelineInput,
  RoomUpdateBotInput,
  RoomUpdateMemberHeartbeatInput,
  RoomRunHeartbeatNowInput,
  RoomWakeMemberInput,
  RoomWakeMemberResult,
  RoomWorkLedger,
} from "./room.ts";
import {
  ROOM_TASK_LEDGER_WS_METHODS,
  RoomDecisionAnswerInput,
  RoomDecisionCreateInput,
  RoomDecisionListInput,
  RoomDecisionListResult,
  RoomDecisionMutationResult,
  RoomTaskClaimInput,
  RoomTaskCreateInput,
  RoomTaskLedgerError,
  RoomTaskListInput,
  RoomTaskListResult,
  RoomTaskMutationResult,
  RoomTaskUpdateInput,
} from "./roomTaskLedger.ts";
import {
  RoomAddBotMemberInput,
  RoomAddMemberNoteInput,
  RoomInstanceNote,
  RoomInstantiateMemberInput,
  RoomListMemberNotesInput,
  RoomListMemberNotesResult,
  RoomMemberInstance,
  RoomMemberUpgradePreview,
  RoomPreviewMemberUpgradeInput,
  RoomRemoveMemberInstanceInput,
  RoomRemoveMemberNoteInput,
  RoomSetFolderAccessInput,
  RoomUpdateMemberInstanceInput,
  RoomUpdateMemberNoteInput,
  RoomUpdateOrchestrationInput,
  RoomUpgradeMemberInstanceInput,
} from "./roomInstance.ts";
import {
  BOT_TEMPLATE_WS_METHODS,
  BotTemplate,
  BotTemplateCloneInput,
  BotTemplateCreateInput,
  BotTemplateError,
  BotTemplateExportDirectoryInput,
  BotTemplateExportDirectoryResult,
  BotTemplateGetInput,
  BotTemplateGetVersionInput,
  BotTemplateImportDirectoryInput,
  BotTemplateImportDirectoryResult,
  BotTemplateListInput,
  BotTemplateListResult,
  BotTemplateListVersionsInput,
  BotTemplateListVersionsResult,
  BotTemplateRemoveInput,
  BotTemplateRemoveResult,
  BotTemplateRestoreInput,
  BotTemplateUpdateInput,
  BotTemplateVersion,
} from "./botTemplate.ts";
import {
  BOT_WS_METHODS,
  Bot,
  BotAddNoteInput,
  BotCreateInput,
  BotGetInput,
  BotListInput,
  BotListNotesInput,
  BotListNotesResult,
  BotListResult,
  BotNote,
  BotPreviewUpgradeInput,
  BotRemoveInput,
  BotRemoveNoteInput,
  BotRemoveResult,
  BotRestoreInput,
  BotRotateSessionInput,
  BotRotateSessionResult,
  BotSendMessageInput,
  BotSendMessageResult,
  BotUpdateInput,
  BotUpdateNoteInput,
  BotUpgradeInput,
} from "./bot.ts";
import {
  AgentMcpServers,
  AgentToolsList,
  AgentToolsListError,
  AgentToolsListInput,
} from "./agentTools.ts";
import {
  McpAppCallToolInput,
  McpAppCallToolResult,
  McpAppReadResourceInput,
  McpAppReadResourceResult,
  McpAppRequestError,
  McpAppToolInfo,
  McpAppToolInfoInput,
  McpAppUpdateModelContextInput,
} from "./mcpApps.ts";
import {
  CanvasAgentRequest,
  CanvasReportInput,
  CanvasSubscribeAgentRequestsInput,
} from "./mediaCanvas.ts";
import {
  PeerLink,
  PeerLinkClientPairingInput,
  PeerLinkLinkPairingInput,
  PeerLinkClientPairingResult,
  PeerLinkCreateInput,
  PeerLinkError,
  PeerLinkName,
  PeerLinkRemoveInput,
  PeerLinkRemoveResult,
  PeerLinkRequestAnswerInput,
  PeerLinkRequestError,
  ThreadHandoffError,
  PeerLinkSummary,
  PeerLinkThreadHistoryInput,
  PeerLinkSubscribeThreadInput,
  PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
} from "./peerLink.ts";
import {
  ChatGptReconnectProfileInput,
  ChatGptReconnectProfile,
  ChatGptImportProfileInput,
  ChatGptHandoffInput,
  ChatGptHandoffState,
} from "./providerSetup.ts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { SecretSourceCheckResult } from "./settingsSecretValue.ts";
import { DetectLocalAgentsResult } from "./localAgents.ts";
import { SecretReference } from "./secretReference.ts";
import {
  ProviderAuthCancelInput,
  ProviderAuthCompleteInput,
  ProviderAuthState,
  ProviderAuthStartInput,
  ProviderAuthRemoveMethodInput,
  ProviderAuthRespondInput,
  ProviderInstallCancelInput,
  ProviderInstallState,
  ProviderSetupError,
  ProviderSetupInput,
} from "./providerSetup.ts";

import {
  AcpRegistryAcceptUrlAuthInput,
  AcpRegistryAcceptUrlAuthResult,
  AcpRegistryDeleteSessionInput,
  AcpRegistryDeleteSessionResult,
  AcpRegistryDisableProviderInput,
  AcpRegistryDisableProviderResult,
  AcpRegistryImportSessionInput,
  AcpRegistryImportSessionResult,
  AcpRegistryListSessionsInput,
  AcpRegistryListSessionsResult,
  AcpRegistryListProvidersInput,
  AcpRegistryListProvidersResult,
  AcpRegistryLogoutInput,
  AcpRegistryLogoutResult,
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  AcpRegistryOperationError,
  AcpRegistryPrepareInput,
  AcpRegistryPrepareResult,
  AcpRegistrySearchInput,
  AcpRegistrySearchResult,
  AcpRegistrySetProviderInput,
  AcpRegistrySetProviderResult,
} from "./acpRegistry.ts";
import { ExternalLauncherError, LaunchEditorInput } from "./editor.ts";
import {
  AuthAccessStreamError,
  AuthAccessStreamEvent,
  AuthChangedTriggerAddressesResult,
  AuthDismissTriggerAddressInput,
  AuthTriggerAddressError,
  AuthTriggerAddressesOnRevokeInput,
  AuthTriggerAddressesOnRevokeResult,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { ClientActivityReportInput } from "./background.ts";
import {
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import {
  WorkspaceFoldersError,
  TaskFolder,
  TaskFolderError,
  WorkspaceAddTaskFolderRepositoryInput,
  FolderTrust,
  FolderTrustError,
  WorkspaceApproveLayoutCommandsInput,
  WorkspaceFolderTrustInput,
  WorkspaceSetFolderTrustInput,
  WorkspaceLayoutCommandsInput,
  WorkspaceLayoutCommandsResult,
  WorkspaceListFoldersInput,
  WorkspaceListFoldersResult,
  WorkspaceScanFoldersInput,
  WorkspaceScanFoldersResult,
  WorkspaceTaskFolderInput,
  WorkspaceTaskFolderResult,
} from "./workspaceFolders.ts";
import {
  AgentSessionImportInput,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionImportResult,
  AgentSessionScanInput,
  AgentSessionScanResult,
  AgentSessionScanError,
} from "./agentSessions.ts";
import {
  AssetAccessError,
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  AttachmentUploadSigningKeyError,
} from "./assets.ts";
import {
  PersistChatAttachmentsError,
  PersistChatAttachmentsInput,
  PersistChatAttachmentsResult,
} from "./chatAttachment.ts";
import {
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetTurnDiffError,
} from "./checkpointDiff.ts";
import {
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
  WorktreeSetupStreamEvent,
  WorktreeSetupSubscribeInput,
} from "./worktreeSetup.ts";
import {
  GitActionProgressEvent,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  GitCommandError,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  GitManagerServiceError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  VcsPullInput,
  GitPullRequestRefInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  VcsStatusInput,
  VcsBranchStatus,
  VcsStatusSubscriptionInput,
  VcsRefreshStatusResponse,
  VcsStatusStreamEvent,
} from "./git.ts";
import {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "./review.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import { OrchestrationSearchThreadsError } from "./threadSearch.ts";
import {
  ProviderMcpSignInCompleteInput,
  ProviderMcpSignInCompleteResult,
  ProviderMcpSignInError,
  ProviderMcpSignInStartInput,
  ProviderMcpSignInStartResult,
  McpGatewayServerInput,
  McpGatewayServers,
  McpServerIcons,
  McpGatewaySignInCompleteInput,
  McpGatewaySignInStartResult,
  ProviderUploadFeedbackError,
  ProviderUploadFeedbackInput,
  ProviderUploadFeedbackResult,
} from "./provider.ts";
import { ProviderInstanceId, ProviderInstanceMutation } from "./providerInstance.ts";
import {
  GatewaySelector,
  GatewayKeyLoginInput,
  GatewaySetCustomModelsInput,
  GatewaySetCustomModelsResult,
  GatewayLoginError,
  GatewayLoginInput,
  GatewayLoginResult,
  GatewayLogoutResult,
  GatewayStatusResult,
  GatewayDevicePollInput,
  GatewayDevicePollResult,
  GatewayDeviceStartInput,
  GatewayDeviceStartResult,
  GatewayRegisterInput,
  GatewayRegisterOptions,
  GatewayRegisterOptionsInput,
  GatewaySendVerifyCodeInput,
  GatewaySendVerifyCodeResult,
} from "./gatewayAccount.ts";
import {
  GlobalInstructionsError,
  GlobalInstructionsFile,
  GlobalInstructionsResult,
  GlobalInstructionsWriteInput,
} from "./globalInstructions.ts";
import {
  DiscoverProviderModelsError,
  DiscoverProviderModelsInput,
  DiscoverProviderModelsResult,
} from "./providerRelayDiscovery.ts";
import {
  IssueCandidates,
  IssueCandidatesInput,
  IssueCommentInput,
  IssueCommentsPage,
  IssueCommentsPageInput,
  IssueCreateInput,
  IssueCreateResult,
  IssueDetail,
  IssueLinkedThreadsResult,
  IssueDetailInput,
  IssueListInput,
  IssueListResult,
  IssueOperationError,
  IssueReactionInput,
  IssueScopeRef,
  IssueSetStateInput,
  IssueTemplateList,
  IssueTrackerBindProjectInput,
  IssueTrackerConnectInput,
  IssueTrackerConnection,
  IssueTrackerConnectionError,
  IssueTrackerConnectionList,
  IssueUnavailableError,
  IssueUpdateInput,
  ThreadIssueKey,
} from "./issue.ts";
import {
  GuestShareCreateError,
  GuestShareCreateInput,
  GuestShareCreateResult,
} from "./guestShare.ts";
import { PullRequestReviewGuideResult } from "./pullRequestReviewGuide.ts";
import {
  PullRequestActionInput,
  PullRequestActivity,
  PullRequestChangeBreakdown,
  PullRequestCommentInput,
  PullRequestCommentUpdateInput,
  PullRequestDetail,
  PullRequestPreview,
  PullRequestChecks,
  PullRequestDiffFileContentsInput,
  PullRequestDiffFileContentsResult,
  PullRequestFilesViewedResult,
  PullRequestInvalidateInput,
  PullRequestRefreshSignal,
  PullRequestReportStateInput,
  PullRequestSubscribeRefreshesInput,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListStatsInput,
  PullRequestListStatsResult,
  PullRequestFilterOptions,
  PullRequestFilterOptionsInput,
  PullRequestOperationError,
  PullRequestReactionInput,
  PullRequestRef,
  PullRequestRoutingResult,
  PullRequestRoutingIdentityInput,
  PullRequestRoutingIdentityResult,
  PullRequestStack,
  PullRequestLinkedThreadsResult,
  PullRequestSummary,
  PullRequestReviewerCandidateList,
  PullRequestReviewerCandidatesInput,
  PullRequestReviewerRequestInput,
  PullRequestLabelCandidateList,
  PullRequestLabelChangeInput,
  PullRequestSetFilesViewedInput,
  PullRequestSubmitReviewInput,
  PullRequestThreadCommentsInput,
  PullRequestThreadCommentsResult,
  PullRequestThreadReplyInput,
  PullRequestThreadResolutionInput,
  PullRequestUnavailableError,
  PullRequestUpdateInput,
} from "./pullRequest.ts";
import {
  RelayClientInstallFailedError,
  RelayClientInstallProgressEventSchema,
  RelayClientStatusSchema,
} from "./relayClient.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationGetWorkflowScriptError,
  OrchestrationV2GetNativeChildWorkError,
  OrchestrationV2StopWorkflowError,
  OrchestrationV2ForceStopThreadError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2CommandOutputError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadContextError,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2ThreadLaunchError,
} from "./orchestrationV2.ts";
import {
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectCreateFromThreadInput,
  ProjectCreateFromThreadResult,
  ProjectEnsureScratchResult,
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import {
  TerminalAttachInput,
  TerminalObserveInput,
  TerminalAttachStreamEvent,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalError,
  TerminalMetadataStreamEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "./terminal.ts";
import {
  DiscoveredLocalServerList,
  ConfiguredLocalServerUrls,
  HtmlPreviewTheme,
  PreviewCloseInput,
  PreviewError,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewClearProfileError,
  PreviewClearProfileInput,
  PreviewReportProfilesInput,
  PreviewStopLocalServerError,
  PreviewStopLocalServerInput,
  PreviewOpenInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewAdjustInput,
  PreviewSessionSnapshot,
} from "./preview.ts";
import {
  ComputerUseError,
  ComputerUseOpenPermissionsInput,
  ComputerUseOpenPermissionsResult,
  ComputerUseStatus,
} from "./computerUse.ts";
import {
  DeviceActionInput,
  DeviceCloseInput,
  DeviceConfigureInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceError,
  DeviceListInput,
  SshDeviceHostConfig,
  DeviceEasAccount,
  DeviceEasAccountError,
  DeviceEasAccountInput,
  DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  DeviceSimlockIdentityInput,
  DeviceHostSummary,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
} from "./device.ts";
import {
  ServerConfigStreamEvent,
  DesktopUpdateCommitInput,
  ServerPrepareTriageError,
  ServerPrepareTriageInput,
  ServerPrepareTriageResult,
  ServerConfig,
  ServerProviderUpdateError,
  ServerProviderUpdateInput,
  ServerLifecycleStreamEvent,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerProviderUpdatedPayload,
  ProviderRuntimeModeLimitsInput,
  ProviderRuntimeModeLimitsResult,
  ServerSelfUpdateError,
  ServerNpmRelease,
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  ServerSelfUpdateInput,
  ServerSelfUpdateProgressEvent,
  ServerSelfUpdateResult,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import {
  HostResourcesSnapshot,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "./resourceTelemetry.ts";
import {
  UsageLimitSourceError,
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
} from "./providerUsageLimits.ts";
import { UsagePricing, UsageReadError, UsageSummary, UsageSummaryInput } from "./usage.ts";
import {
  StorageCleanupReport,
  DatabaseReclaimError,
  DatabaseStorageStatus,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsUpdateResult,
  ClientServerSettingsPatch,
  ListTextGeneratorModelsInput,
  ListTextGeneratorModelsResult,
  TextGeneratorError,
} from "./settings.ts";
import {
  WorkflowAnswerInput,
  WorkflowRequestError,
  WorkflowDefinitionChangeResult,
  WorkflowDefinitionDeleteInput,
  WorkflowDefinitionFiles,
  WorkflowDefinitionGetInput,
  WorkflowDefinitionSaveInput,
  WorkflowRunCancelInput,
  WorkflowRunDetail,
  WorkflowRunGetInput,
  WorkflowRunResumeInput,
  WorkflowRunsAbout,
  WorkflowRunsAboutInput,
  WorkflowCounts,
  WorkflowRunsUpdate,
  WorkflowRunsSubscribeInput,
} from "./workflow.ts";
import {
  DYNAMIC_WORKFLOW_WS_METHODS,
  DynamicWorkflowAgentControlInput,
  DynamicWorkflowApproveInput,
  DynamicWorkflowDenyInput,
  DynamicWorkflowGetInput,
  DynamicWorkflowListInput,
  DynamicWorkflowListResult,
  DynamicWorkflowRequestError,
  DynamicWorkflowResumeInput,
  DynamicWorkflowRunDetail,
  DynamicWorkflowSaveInput,
  DynamicWorkflowSaveResult,
  DynamicWorkflowSavedListInput,
  DynamicWorkflowSavedListResult,
  DynamicWorkflowStartInput,
  DynamicWorkflowStartResult,
  DynamicWorkflowStopInput,
} from "./dynamicWorkflow.ts";
import {
  ScheduledTaskDeleteInput,
  ScheduledTaskDeleteResult,
  ScheduledTaskError,
  ScheduledTaskListInput,
  ScheduledTaskListResult,
  ScheduledTaskRunNowInput,
  ScheduledTaskRotateWebhookTokenInput,
  ScheduledTaskListWebhookDeliveriesInput,
  ScheduledTaskListWebhookDeliveriesResult,
  ScheduledTaskGetWebhookDeliveryInput,
  ScheduledTaskGetWebhookDeliveryResult,
  ScheduledTaskRunNowResult,
  ScheduledTaskSetEnabledInput,
  ScheduledTaskUpsertInput,
  ScheduledTaskMutationResult,
} from "./scheduledTask.ts";
import { SecretRequestAnswerInput, SecretRequestError } from "./secretRequest.ts";
import { AgentFeedbackAnswerInput, AgentFeedbackRequestError } from "./agentFeedback.ts";
import {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "./projectClone.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
  SourceControlAppAccess,
  SourceControlAppAccessInput,
  SourceControlStarredInput,
  SourceControlSignInError,
  SourceControlSignInInput,
  SourceControlSignInPrompt,
  SourceControlSignInResult,
} from "./sourceControl.ts";
import { VcsError } from "./vcs.ts";
import { Project, ProjectMutation, ProjectMutationError } from "./project.ts";

export const WS_METHODS = {
  projectsListEntries: "projects.listEntries",
  projectsListIgnoredFiles: "projects.listIgnoredFiles",
  projectsReadFile: "projects.readFile",
  projectsSearchContents: "projects.searchContents",
  projectsSearchEntries: "projects.searchEntries",
  projectsWriteFile: "projects.writeFile",
  projectsMutate: "projects.mutate",
  projectsEnsureScratch: "projects.ensureScratch",
  projectsCreateNew: "projects.createNew",
  projectsCreateFromThread: "projects.createFromThread",
  threadsMoveWorkspace: "threads.moveWorkspace",

  shellOpenInEditor: "shell.openInEditor",

  filesystemBrowse: "filesystem.browse",
  workspaceListFolders: "workspace.listFolders",
  workspaceScanFolders: "workspace.scanFolders",
  workspaceTaskFolder: "workspace.taskFolder",
  workspaceAddTaskFolderRepository: "workspace.addTaskFolderRepository",
  workspaceLayoutCommands: "workspace.layoutCommands",
  workspaceApproveLayoutCommands: "workspace.approveLayoutCommands",
  workspaceFolderTrust: "workspace.folderTrust",
  workspaceSetFolderTrust: "workspace.setFolderTrust",
  filesystemGetMetadata: "filesystem.getMetadata",
  agentSessionsScan: "agentSessions.scan",
  agentSessionsImport: "agentSessions.import",
  assetsCreateUrl: "assets.createUrl",
  assetsPersistChatAttachments: "assets.persistChatAttachments",
  attachmentsCreateUploadUrl: "attachments.createUploadUrl",
  attachmentsDelete: "attachments.delete",

  mcpAppsCallTool: "mcpApps.callTool",
  mcpAppsToolInfo: "mcpApps.toolInfo",
  mcpAppsReadResource: "mcpApps.readResource",
  mcpAppsUpdateModelContext: "mcpApps.updateModelContext",

  providerUploadFeedback: "provider.uploadFeedback",
  providerMcpSignInStart: "provider.mcpSignIn.start",
  mcpGatewayServers: "mcpGateway.servers",
  mcpServerIcons: "mcpGateway.serverIcons",
  mcpGatewaySignInStart: "mcpGateway.signIn.start",
  mcpGatewaySignInComplete: "mcpGateway.signIn.complete",
  mcpGatewaySignOut: "mcpGateway.signOut",
  providerMcpSignInComplete: "provider.mcpSignIn.complete",
  providerAuthStart: "provider.auth.start",
  providerConsumeResetCredit: "provider.consumeResetCredit",
  providerAuthComplete: "provider.auth.complete",
  chatGptReconnectProfile: "provider.chatgpt.reconnect-profile",
  chatGptImportProfile: "provider.chatgpt.import-profile",
  chatGptHandoffSubscribe: "provider.chatgpt.handoff.subscribe",
  providerAuthRespond: "provider.auth.respond",
  providerAuthCancel: "provider.auth.cancel",
  providerAuthRemoveMethod: "provider.auth.removeMethod",
  providerAuthLogout: "provider.auth.logout",
  providerAuthSubscribe: "provider.auth.subscribe",
  providerInstallStart: "provider.install.start",
  providerInstallCancel: "provider.install.cancel",
  providerInstallSubscribe: "provider.install.subscribe",
  providerInstallRemove: "provider.install.remove",
  providerDiscoverModels: "provider.discoverModels",

  vcsPull: "vcs.pull",
  vcsRefreshStatus: "vcs.refreshStatus",
  vcsListRefs: "vcs.listRefs",
  vcsCreateWorktree: "vcs.createWorktree",
  vcsRemoveWorktree: "vcs.removeWorktree",
  vcsCreateRef: "vcs.createRef",
  vcsSwitchRef: "vcs.switchRef",
  vcsInit: "vcs.init",

  gitRunStackedAction: "git.runStackedAction",
  gitResolvePullRequest: "git.resolvePullRequest",
  gitPreparePullRequestThread: "git.preparePullRequestThread",

  reviewGetBranchCommits: "review.getBranchCommits",
  reviewGetDiffPreview: "review.getDiffPreview",
  reviewGetDiffFileContents: "review.getDiffFileContents",

  terminalOpen: "terminal.open",
  terminalAttach: "terminal.attach",
  terminalObserve: "terminal.observe",
  terminalWrite: "terminal.write",
  terminalResize: "terminal.resize",
  terminalClear: "terminal.clear",
  terminalClose: "terminal.close",

  previewOpen: "preview.open",
  previewResize: "preview.resize",
  previewAdjust: "preview.adjust",
  previewClose: "preview.close",
  previewList: "preview.list",
  previewClearProfile: "preview.clearProfile",
  previewReportProfiles: "preview.reportProfiles",
  previewReportStatus: "preview.reportStatus",
  previewStopLocalServer: "preview.stopLocalServer",

  computerUseStatus: "computerUse.status",
  computerUseOpenPermissions: "computerUse.openPermissions",
  computerUseResetPermissions: "computerUse.resetPermissions",
  deviceConfigure: "device.configure",
  deviceList: "device.list",
  deviceTestHost: "device.testHost",
  deviceEasAccount: "device.easAccount",
  deviceSimlockIdentity: "device.simlockIdentity",
  deviceOpen: "device.open",
  deviceClose: "device.close",
  deviceShutdown: "device.shutdown",
  deviceDetail: "device.detail",
  deviceAction: "device.action",

  serverProbe: "server.probe",
  serverGetConfig: "server.getConfig",
  serverGetNpmRelease: "server.getNpmRelease",
  serverRefreshProviders: "server.refreshProviders",
  toolsList: "tools.list",
  toolsAgentMcpServers: "tools.agentMcpServers",
  serverGetProviderRuntimeModeLimits: "server.getProviderRuntimeModeLimits",
  serverUpdateProvider: "server.updateProvider",
  serverUpdateServer: "server.updateServer",
  serverUpdateServerWithProgress: "server.updateServerWithProgress",
  serverCommitDesktopUpdate: "server.commitDesktopUpdate",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverRemoveKeybinding: "server.removeKeybinding",
  serverRunStorageCleanup: "server.runStorageCleanup",
  serverGetStorageCleanupReport: "server.getStorageCleanupReport",
  serverGetDatabaseStorage: "server.getDatabaseStorage",
  serverReclaimDatabaseSpace: "server.reclaimDatabaseSpace",
  peerLinksList: "peerLinks.list",
  peerLinksNames: "peerLinks.names",
  threadHandoffOptions: "threadHandoff.options",
  threadHandoffStart: "threadHandoff.start",
  threadHandoffCancel: "threadHandoff.cancel",
  threadHandoffAdopt: "threadHandoff.adopt",
  peerLinksLink: "peerLinks.link",
  peerLinksUnlink: "peerLinks.unlink",
  peerLinksAnswerRequest: "peerLinks.answerRequest",
  peerLinksSubscribeThread: "peerLinks.subscribeThread",
  peerLinksThreadHistoryPage: "peerLinks.threadHistoryPage",
  peerLinksThreadItem: "peerLinks.threadItem",
  peerLinksPairClient: "peerLinks.pairClient",
  peerLinksPairLink: "peerLinks.pairLink",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverDiscoverSourceControl: "server.discoverSourceControl",
  serverCheckSecretSource: "server.checkSecretSource",
  serverSearchAcpRegistry: "server.searchAcpRegistry",
  serverDetectLocalAgents: "server.detectLocalAgents",
  serverPrepareAcpRegistryAgent: "server.prepareAcpRegistryAgent",
  serverUninstallAcpRegistryManagedBinary: "server.uninstallAcpRegistryManagedBinary",
  serverAcceptAcpRegistryUrlAuth: "server.acceptAcpRegistryUrlAuth",
  serverListAcpRegistrySessions: "server.listAcpRegistrySessions",
  serverImportAcpRegistrySession: "server.importAcpRegistrySession",
  serverDeleteAcpRegistrySession: "server.deleteAcpRegistrySession",
  serverListAcpRegistryProviders: "server.listAcpRegistryProviders",
  serverSetAcpRegistryProvider: "server.setAcpRegistryProvider",
  serverDisableAcpRegistryProvider: "server.disableAcpRegistryProvider",
  serverLogoutAcpRegistry: "server.logoutAcpRegistry",
  // Names from before the gateway rename; shipped clients still call them.
  serverNoexpLogin: "server.noexpLogin",
  serverNoexpKeyLogin: "server.noexpKeyLogin",
  serverNoexpSetCustomModels: "server.noexpSetCustomModels",
  serverNoexpLogout: "server.noexpLogout",
  serverNoexpStatus: "server.noexpStatus",
  serverGatewayLogin: "server.gatewayLogin",
  serverGatewayKeyLogin: "server.gatewayKeyLogin",
  serverGatewaySetCustomModels: "server.gatewaySetCustomModels",
  serverGatewayLogout: "server.gatewayLogout",
  serverGatewayStatus: "server.gatewayStatus",
  serverGatewayDeviceStart: "server.gatewayDeviceStart",
  serverGatewayDevicePoll: "server.gatewayDevicePoll",
  serverGatewayRegisterOptions: "server.gatewayRegisterOptions",
  serverGatewaySendVerifyCode: "server.gatewaySendVerifyCode",
  serverGatewayRegister: "server.gatewayRegister",
  serverGetGlobalInstructions: "server.getGlobalInstructions",
  serverWriteGlobalInstructions: "server.writeGlobalInstructions",
  serverGetTraceDiagnostics: "server.getTraceDiagnostics",
  serverGetProcessDiagnostics: "server.getProcessDiagnostics",
  serverGetHostResources: "server.getHostResources",
  serverGetProcessResourceHistory: "server.getProcessResourceHistory",
  serverGetResourceTelemetryHistory: "server.getResourceTelemetryHistory",
  serverRetryResourceTelemetry: "server.retryResourceTelemetry",
  serverListTextGeneratorModels: "server.listTextGeneratorModels",
  serverPrepareTriage: "server.prepareTriage",
  serverSignalProcess: "server.signalProcess",
  serverReportClientActivity: "server.reportClientActivity",
  serverGetUsageSummary: "server.getUsageSummary",
  serverRefreshUsageRates: "server.refreshUsageRates",

  workflowsSubscribe: "workflows.subscribe",
  workflowsCounts: "workflows.counts",
  workflowsGet: "workflows.get",
  workflowsAbout: "workflows.about",
  workflowsStart: "workflows.start",
  workflowsAnswer: "workflows.answer",
  workflowsResume: "workflows.resume",
  workflowsCancel: "workflows.cancel",
  workflowsGetDefinition: "workflows.getDefinition",
  workflowsSaveDefinition: "workflows.saveDefinition",
  workflowsDeleteDefinition: "workflows.deleteDefinition",

  dynamicWorkflowStart: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowStart,
  dynamicWorkflowApprove: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowApprove,
  dynamicWorkflowDeny: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowDeny,
  dynamicWorkflowStop: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowStop,
  dynamicWorkflowPause: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowPause,
  dynamicWorkflowResumePaused: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowResumePaused,
  dynamicWorkflowStopAgent: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowStopAgent,
  dynamicWorkflowRestartAgent: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowRestartAgent,
  dynamicWorkflowResume: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowResume,
  dynamicWorkflowGet: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowGet,
  dynamicWorkflowList: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowList,
  dynamicWorkflowSavedList: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowSavedList,
  dynamicWorkflowSave: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowSave,

  scheduledTasksSubscribe: "scheduledTasks.subscribe",
  scheduledTasksUpsert: "scheduledTasks.upsert",
  scheduledTasksSetEnabled: "scheduledTasks.setEnabled",
  scheduledTasksDelete: "scheduledTasks.delete",
  scheduledTasksRunNow: "scheduledTasks.runNow",
  scheduledTasksRotateWebhookToken: "scheduledTasks.rotateWebhookToken",
  secretsAnswerRequest: "secrets.answerRequest",
  agentFeedbackAnswerRequest: "agentFeedback.answerRequest",
  guestShareCreate: "guestShare.create",
  scheduledTasksListWebhookDeliveries: "scheduledTasks.listWebhookDeliveries",
  scheduledTasksGetWebhookDelivery: "scheduledTasks.getWebhookDelivery",

  cloudGetRelayClientStatus: "cloud.getRelayClientStatus",
  cloudInstallRelayClient: "cloud.installRelayClient",

  pullRequestsList: "pullRequests.list",
  pullRequestsListStats: "pullRequests.listStats",
  pullRequestsFilterOptions: "pullRequests.filterOptions",
  pullRequestsSummary: "pullRequests.summary",
  pullRequestsRouting: "pullRequests.routing",
  pullRequestsRoutingIdentity: "pullRequests.routingIdentity",
  pullRequestsStack: "pullRequests.stack",
  pullRequestsLinkedThreads: "pullRequests.linkedThreads",
  pullRequestsDetail: "pullRequests.detail",
  pullRequestsPreview: "pullRequests.preview",
  pullRequestsChecks: "pullRequests.checks",
  pullRequestsActivity: "pullRequests.activity",
  pullRequestsReviewGuide: "pullRequests.reviewGuide",
  pullRequestsGenerateReviewGuide: "pullRequests.generateReviewGuide",
  pullRequestsThreadComments: "pullRequests.threadComments",
  pullRequestsDiffFileContents: "pullRequests.diffFileContents",
  pullRequestsFilesViewed: "pullRequests.filesViewed",
  pullRequestsChangeBreakdown: "pullRequests.changeBreakdown",
  pullRequestsSetFilesViewed: "pullRequests.setFilesViewed",
  pullRequestsRunAction: "pullRequests.runAction",
  pullRequestsUpdate: "pullRequests.update",
  pullRequestsComment: "pullRequests.comment",
  pullRequestsUpdateComment: "pullRequests.updateComment",
  pullRequestsSubmitReview: "pullRequests.submitReview",
  pullRequestsReplyToThread: "pullRequests.replyToThread",
  pullRequestsSetThreadResolution: "pullRequests.setThreadResolution",
  pullRequestsSetReaction: "pullRequests.setReaction",
  pullRequestsInvalidate: "pullRequests.invalidate",
  pullRequestsReportState: "pullRequests.reportState",
  pullRequestsSubscribeRefreshes: "pullRequests.subscribeRefreshes",
  pullRequestsSubscribeLinkedThreadRefreshes: "pullRequests.subscribeLinkedThreadRefreshes",
  pullRequestsReviewerCandidates: "pullRequests.reviewerCandidates",
  pullRequestsRequestReviewers: "pullRequests.requestReviewers",
  pullRequestsLabelCandidates: "pullRequests.labelCandidates",
  pullRequestsSetLabels: "pullRequests.setLabels",

  // Issue tracking methods
  issuesList: "issues.list",
  issuesDetail: "issues.detail",
  issuesComments: "issues.comments",
  issuesTemplates: "issues.templates",
  issuesCandidates: "issues.candidates",
  issuesCreate: "issues.create",
  issuesComment: "issues.comment",
  issuesUpdate: "issues.update",
  issuesSetState: "issues.setState",
  issuesReact: "issues.react",
  issuesLinkedThreads: "issues.linkedThreads",

  ...BOT_TEMPLATE_WS_METHODS,
  ...BOT_WS_METHODS,
  ...DISPATCH_WS_METHODS,
  ...ROOM_TASK_LEDGER_WS_METHODS,

  roomsListBots: "rooms.listBots",
  roomsCreateBot: "rooms.createBot",
  roomsUpdateBot: "rooms.updateBot",
  roomsList: "rooms.list",
  roomsGet: "rooms.get",
  roomsCreate: "rooms.create",
  roomsAddMember: "rooms.addMember",
  roomsAddBotMember: "rooms.addBotMember",
  roomsRemoveMember: "rooms.removeMember",
  roomsInstantiateMember: "rooms.instantiateMember",
  roomsUpdateMemberInstance: "rooms.updateMemberInstance",
  roomsPreviewMemberUpgrade: "rooms.previewMemberUpgrade",
  roomsUpgradeMemberInstance: "rooms.upgradeMemberInstance",
  roomsRemoveMemberInstance: "rooms.removeMemberInstance",
  roomsBindProject: "rooms.bindProject",
  roomsAddFolder: "rooms.addFolder",
  roomsRemoveFolder: "rooms.removeFolder",
  roomsSetFolderAccess: "rooms.setFolderAccess",
  roomsUpdateOrchestration: "rooms.updateOrchestration",
  roomsListMemberNotes: "rooms.listMemberNotes",
  roomsAddMemberNote: "rooms.addMemberNote",
  roomsUpdateMemberNote: "rooms.updateMemberNote",
  roomsRemoveMemberNote: "rooms.removeMemberNote",
  roomsSummon: "rooms.summon",
  roomsPostMessage: "rooms.postMessage",
  roomsStop: "rooms.stop",
  roomsResume: "rooms.resume",
  roomsArchive: "rooms.archive",
  roomsUnarchive: "rooms.unarchive",
  roomsDelete: "rooms.delete",
  roomsAcceptPending: "rooms.acceptPending",
  roomsTimeline: "rooms.timeline",
  roomsContext: "rooms.context",
  roomsRebuildSummary: "rooms.rebuildSummary",
  roomsRotateMemberSession: "rooms.rotateMemberSession",
  roomsBotNotes: "rooms.botNotes",
  roomsAddPin: "rooms.addPin",
  roomsRemovePin: "rooms.removePin",
  roomsAddBotNote: "rooms.addBotNote",
  roomsUpdateBotNote: "rooms.updateBotNote",
  roomsRemoveBotNote: "rooms.removeBotNote",
  roomsUpdateMemberHeartbeat: "rooms.updateMemberHeartbeat",
  roomsRunHeartbeatNow: "rooms.runHeartbeatNow",
  /** @deprecated Kept temporarily for backward compatibility with older clients. */
  roomsWakeMember: "rooms.wakeMember",
  issueTrackersList: "issueTrackers.list",
  issueTrackersConnect: "issueTrackers.connect",
  issueTrackersBindProject: "issueTrackers.bindProject",

  sourceControlLookupRepository: "sourceControl.lookupRepository",
  sourceControlCloneRepository: "sourceControl.cloneRepository",
  sourceControlPublishRepository: "sourceControl.publishRepository",
  sourceControlSignInStart: "sourceControl.signInStart",
  sourceControlSignInWait: "sourceControl.signInWait",
  sourceControlSignInCancel: "sourceControl.signInCancel",
  sourceControlAppAccess: "sourceControl.appAccess",
  sourceControlStarred: "sourceControl.starred",
  sourceControlStar: "sourceControl.star",
  projectCloneStart: "projectClone.start",
  projectCloneCancel: "projectClone.cancel",
  projectCloneRetry: "projectClone.retry",
  subscribeProjectClones: "subscribeProjectClones",

  subscribeVcsStatus: "subscribeVcsStatus",
  subscribeVcsBranch: "subscribeVcsBranch",
  vcsRefreshBranch: "vcs.refreshBranch",
  subscribeWorktreeSetup: "subscribeWorktreeSetup",
  worktreeSetupCancel: "worktreeSetup.cancel",
  subscribeTerminalMetadata: "subscribeTerminalMetadata",
  subscribePreviewEvents: "subscribePreviewEvents",
  subscribeHtmlPreviewTheme: "subscribeHtmlPreviewTheme",
  canvasSubscribeAgentRequests: "canvas.subscribeAgentRequests",
  canvasReport: "canvas.report",
  subscribeDiscoveredLocalServers: "subscribeDiscoveredLocalServers",
  subscribeDeviceState: "subscribeDeviceState",
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeAuthAccess: "subscribeAuthAccess",
  authTriggerAddressesOnRevoke: "auth.triggerAddressesOnRevoke",
  authChangedTriggerAddresses: "auth.changedTriggerAddresses",
  authDismissTriggerAddress: "auth.dismissTriggerAddress",
  subscribeResourceTelemetry: "subscribeResourceTelemetry",
} as const;

const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

const WsServerProbeRpc = Rpc.make(WS_METHODS.serverProbe, {
  payload: Schema.Struct({}),
  success: Schema.Struct({
    serverTime: Schema.optionalKey(IsoDateTime),
  }),
  error: EnvironmentAuthorizationError,
});

const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    instanceId: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(TrimmedNonEmptyString),
    fresh: Schema.optional(Schema.Boolean),
    /** Bypass model caches; explicit rediscovery may open sessions, background refreshes must not. */
    refreshModels: Schema.optional(Schema.Boolean),
    /**
     * A model picker opened: refetch a model manifest older than a few minutes and probe providers
     * only when it changed. The other fields are ignored and the config stream carries the result.
     */
    modelCatalogOnly: Schema.optional(Schema.Boolean),
    /**
     * Usage limits view refreshed: refresh usage limit sources and provider usage limits in
     * parallel without full provider health checks, PATH/maintenance lookups, or model discovery.
     * The config stream carries the result. Set `fresh` only for a user's refresh, so providers
     * that read limits at most once per interval, such as Antigravity, read again now.
     */
    limitsOnly: Schema.optional(Schema.Boolean),
    /** Read secret references again; unlocking a vault can prompt on the host, so only explicit user refreshes ask. */
    reloadSecrets: Schema.optional(Schema.Boolean),
    /**
     * Reply without snapshots, or with only the requested instance's cwd snapshot. Snapshots then
     * reach the client only through these replies, so another client's scan shows on its next
     * refresh, at most one TTL later.
     */
    workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
    /** As on `subscribeServerConfig`: add /usage-limits to the replied snapshot. */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** As on `subscribeServerConfig`: a failed cwd scan replies with the machine catalog as a pending snapshot. */
    providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
    /**
     * Reply with no providers; the config stream carries the result. For callers that only wait
     * for the refresh. Ignored with `instanceId` and `cwd`, whose reply is the snapshot.
     */
    omitProviders: Schema.optional(Schema.Boolean),
    /**
     * With `providerCatalogsOnDemand`, a cwd reply also carries the machine slash command names
     * and skills with their `catalogDigest`. Sent by a client whose held lists are not current.
     */
    machineCatalog: Schema.optional(Schema.Boolean),
  }),
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([EnvironmentAuthorizationError, ProviderSetupError]),
});

const WsServerGetProviderRuntimeModeLimitsRpc = Rpc.make(
  WS_METHODS.serverGetProviderRuntimeModeLimits,
  {
    payload: ProviderRuntimeModeLimitsInput,
    success: ProviderRuntimeModeLimitsResult,
    error: EnvironmentAuthorizationError,
  },
);

const WsServerUpdateProviderRpc = Rpc.make(WS_METHODS.serverUpdateProvider, {
  payload: ServerProviderUpdateInput,
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([ServerProviderUpdateError, EnvironmentAuthorizationError]),
});

const WsProviderDiscoverModelsRpc = Rpc.make(WS_METHODS.providerDiscoverModels, {
  payload: DiscoverProviderModelsInput,
  success: DiscoverProviderModelsResult,
  error: Schema.Union([DiscoverProviderModelsError, EnvironmentAuthorizationError]),
});

const ProviderSetupRpcError = Schema.Union([ProviderSetupError, EnvironmentAuthorizationError]);

const WsProviderConsumeResetCreditRpc = Rpc.make(WS_METHODS.providerConsumeResetCredit, {
  payload: ProviderConsumeResetCreditInput,
  success: ProviderConsumeResetCreditResult,
  error: Schema.Union([ProviderSetupError, UsageLimitSourceError, EnvironmentAuthorizationError]),
});

const WsProviderAuthStartRpc = Rpc.make(WS_METHODS.providerAuthStart, {
  payload: ProviderAuthStartInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthRespondRpc = Rpc.make(WS_METHODS.providerAuthRespond, {
  payload: ProviderAuthRespondInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthCompleteRpc = Rpc.make(WS_METHODS.providerAuthComplete, {
  payload: ProviderAuthCompleteInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsChatGptReconnectProfileRpc = Rpc.make(WS_METHODS.chatGptReconnectProfile, {
  payload: ChatGptReconnectProfileInput,
  success: Schema.NullOr(ChatGptReconnectProfile),
  error: ProviderSetupRpcError,
});
const WsChatGptImportProfileRpc = Rpc.make(WS_METHODS.chatGptImportProfile, {
  payload: ChatGptImportProfileInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});
const WsChatGptHandoffSubscribeRpc = Rpc.make(WS_METHODS.chatGptHandoffSubscribe, {
  payload: ChatGptHandoffInput,
  success: ChatGptHandoffState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderAuthCancelRpc = Rpc.make(WS_METHODS.providerAuthCancel, {
  payload: ProviderAuthCancelInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthRemoveMethodRpc = Rpc.make(WS_METHODS.providerAuthRemoveMethod, {
  payload: ProviderAuthRemoveMethodInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthLogoutRpc = Rpc.make(WS_METHODS.providerAuthLogout, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthSubscribeRpc = Rpc.make(WS_METHODS.providerAuthSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderInstallStartRpc = Rpc.make(WS_METHODS.providerInstallStart, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsProviderInstallCancelRpc = Rpc.make(WS_METHODS.providerInstallCancel, {
  payload: ProviderInstallCancelInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsProviderInstallSubscribeRpc = Rpc.make(WS_METHODS.providerInstallSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderInstallRemoveRpc = Rpc.make(WS_METHODS.providerInstallRemove, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsServerGetNpmReleaseRpc = Rpc.make(WS_METHODS.serverGetNpmRelease, {
  payload: ServerNpmReleaseInput,
  success: Schema.NullOr(ServerNpmRelease),
  error: Schema.Union([ServerNpmReleaseError, EnvironmentAuthorizationError]),
});

const WsServerUpdateServerRpc = Rpc.make(WS_METHODS.serverUpdateServer, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

const WsServerUpdateServerWithProgressRpc = Rpc.make(WS_METHODS.serverUpdateServerWithProgress, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateProgressEvent,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsServerCommitDesktopUpdateRpc = Rpc.make(WS_METHODS.serverCommitDesktopUpdate, {
  payload: DesktopUpdateCommitInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

const WsToolsListRpc = Rpc.make(WS_METHODS.toolsList, {
  payload: AgentToolsListInput,
  success: AgentToolsList,
  error: Schema.Union([AgentToolsListError, ServerSettingsError, EnvironmentAuthorizationError]),
});

/** Servers the environment's agents load from their own configs, ready to add to N9's list. */
const WsToolsAgentMcpServersRpc = Rpc.make(WS_METHODS.toolsAgentMcpServers, {
  payload: Schema.Struct({}),
  success: AgentMcpServers,
  error: EnvironmentAuthorizationError,
});

const WsServerRunStorageCleanupRpc = Rpc.make(WS_METHODS.serverRunStorageCleanup, {
  payload: Schema.Struct({}),
  success: StorageCleanupReport,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});
const WsServerGetStorageCleanupReportRpc = Rpc.make(WS_METHODS.serverGetStorageCleanupReport, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(StorageCleanupReport),
  stream: true,
  error: EnvironmentAuthorizationError,
});

const WsServerGetDatabaseStorageRpc = Rpc.make(WS_METHODS.serverGetDatabaseStorage, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(DatabaseStorageStatus),
  stream: true,
  error: EnvironmentAuthorizationError,
});

const ThreadHandoffProjectChoice = Schema.Struct({
  id: Project.fields.id,
  title: Project.fields.title,
  workspaceRoot: Project.fields.workspaceRoot,
});
export type ThreadHandoffProjectChoice = typeof ThreadHandoffProjectChoice.Type;

const ThreadHandoffOption = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  reason: Schema.NullOr(Schema.String),
  projectSelectionRequired: Schema.optionalKey(Schema.Boolean),
  projectChoices: Schema.optionalKey(Schema.Array(ThreadHandoffProjectChoice)),
});
export type ThreadHandoffOption = typeof ThreadHandoffOption.Type;

const WsThreadHandoffOptionsRpc = Rpc.make(WS_METHODS.threadHandoffOptions, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: Schema.Struct({ options: Schema.Array(ThreadHandoffOption) }),
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

const WsThreadHandoffStartRpc = Rpc.make(WS_METHODS.threadHandoffStart, {
  payload: Schema.Struct({
    threadId: ThreadId,
    environmentId: EnvironmentId,
    projectId: Schema.optional(ProjectId),
    /** The agent's request this accepts, when the move answers one. */
    turnItemId: Schema.optional(TurnItemId),
  }),
  success: OrchestrationV2ThreadHandoff,
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

const WsThreadHandoffCancelRpc = Rpc.make(WS_METHODS.threadHandoffCancel, {
  /**
   * With `turnItemId` it declines that request; without, it cancels a move waiting on its turn
   * or clears a failed one. `handoffId` limits it to that move, so a stale dismiss can't end a
   * newer one.
   */
  payload: Schema.Struct({
    threadId: ThreadId,
    turnItemId: Schema.optional(TurnItemId),
    handoffId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({}),
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

/** Makes a thread that was moved here over a limited link an ordinary thread of this environment. */
const WsThreadHandoffAdoptRpc = Rpc.make(WS_METHODS.threadHandoffAdopt, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: Schema.Struct({}),
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

const WsServerReclaimDatabaseSpaceRpc = Rpc.make(WS_METHODS.serverReclaimDatabaseSpace, {
  payload: Schema.Struct({}),
  error: Schema.Union([DatabaseReclaimError, EnvironmentAuthorizationError]),
});

const WsPeerLinksListRpc = Rpc.make(WS_METHODS.peerLinksList, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

/** The unexpired links' names, readable with thread read access. */
const WsPeerLinksNamesRpc = Rpc.make(WS_METHODS.peerLinksNames, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ links: Schema.Array(PeerLinkName) }),
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksLinkRpc = Rpc.make(WS_METHODS.peerLinksLink, {
  payload: PeerLinkCreateInput,
  success: PeerLink,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksUnlinkRpc = Rpc.make(WS_METHODS.peerLinksUnlink, {
  payload: PeerLinkRemoveInput,
  success: PeerLinkRemoveResult,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

/** A linked environment's thread, as its own thread subscription streams it. */
const WsPeerLinksSubscribeThreadRpc = Rpc.make(WS_METHODS.peerLinksSubscribeThread, {
  payload: PeerLinkSubscribeThreadInput,
  success: OrchestrationV2RpcSchemas.subscribeThread.output,
  error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsPeerLinksThreadHistoryPageRpc = Rpc.make(WS_METHODS.peerLinksThreadHistoryPage, {
  payload: PeerLinkThreadHistoryInput,
  success: OrchestrationV2ThreadHistoryPage,
  error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
});

const WsPeerLinksThreadItemRpc = Rpc.make(WS_METHODS.peerLinksThreadItem, {
  payload: PeerLinkThreadItemInput,
  success: OrchestrationV2RpcSchemas.getTurnItem.output,
  error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
});

const WsPeerLinksPairClientRpc = Rpc.make(WS_METHODS.peerLinksPairClient, {
  payload: PeerLinkClientPairingInput,
  success: PeerLinkClientPairingResult,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksPairLinkRpc = Rpc.make(WS_METHODS.peerLinksPairLink, {
  payload: PeerLinkLinkPairingInput,
  success: PeerLinkClientPairingResult,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksAnswerRequestRpc = Rpc.make(WS_METHODS.peerLinksAnswerRequest, {
  payload: PeerLinkRequestAnswerInput,
  error: Schema.Union([PeerLinkRequestError, EnvironmentAuthorizationError]),
});

// No in-tree caller; installed Swift TestFlight builds still request it.
const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({
    patch: ClientServerSettingsPatch,
    providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
    /** Opt-in: encode the reply as default-stripped sparse settings when `settingsDefaultsDigest` matches. */
    sparseResult: Schema.optionalKey(Schema.Boolean),
    /** Compiled digest of client default `ServerSettings`; mismatches fall back to full settings. */
    settingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: ServerSettingsUpdateResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerDiscoverSourceControlRpc = Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
  payload: Schema.Struct({}),
  success: SourceControlDiscoveryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerCheckSecretSourceRpc = Rpc.make(WS_METHODS.serverCheckSecretSource, {
  payload: Schema.Struct({ source: SecretReference }),
  success: SecretSourceCheckResult,
  error: EnvironmentAuthorizationError,
});

const WsServerSearchAcpRegistryRpc = Rpc.make(WS_METHODS.serverSearchAcpRegistry, {
  payload: AcpRegistrySearchInput,
  success: AcpRegistrySearchResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDetectLocalAgentsRpc = Rpc.make(WS_METHODS.serverDetectLocalAgents, {
  payload: Schema.Struct({}),
  success: DetectLocalAgentsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerPrepareAcpRegistryAgentRpc = Rpc.make(WS_METHODS.serverPrepareAcpRegistryAgent, {
  payload: AcpRegistryPrepareInput,
  success: AcpRegistryPrepareResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerUninstallAcpRegistryManagedBinaryRpc = Rpc.make(
  WS_METHODS.serverUninstallAcpRegistryManagedBinary,
  {
    payload: AcpRegistryManagedBinaryUninstallInput,
    success: AcpRegistryManagedBinaryUninstallResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  },
);

const WsServerAcceptAcpRegistryUrlAuthRpc = Rpc.make(WS_METHODS.serverAcceptAcpRegistryUrlAuth, {
  payload: AcpRegistryAcceptUrlAuthInput,
  success: AcpRegistryAcceptUrlAuthResult,
  error: EnvironmentAuthorizationError,
});

const WsServerListAcpRegistrySessionsRpc = Rpc.make(WS_METHODS.serverListAcpRegistrySessions, {
  payload: AcpRegistryListSessionsInput,
  success: AcpRegistryListSessionsResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerImportAcpRegistrySessionRpc = Rpc.make(WS_METHODS.serverImportAcpRegistrySession, {
  payload: AcpRegistryImportSessionInput,
  success: AcpRegistryImportSessionResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDeleteAcpRegistrySessionRpc = Rpc.make(WS_METHODS.serverDeleteAcpRegistrySession, {
  payload: AcpRegistryDeleteSessionInput,
  success: AcpRegistryDeleteSessionResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerListAcpRegistryProvidersRpc = Rpc.make(WS_METHODS.serverListAcpRegistryProviders, {
  payload: AcpRegistryListProvidersInput,
  success: AcpRegistryListProvidersResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerSetAcpRegistryProviderRpc = Rpc.make(WS_METHODS.serverSetAcpRegistryProvider, {
  payload: AcpRegistrySetProviderInput,
  success: AcpRegistrySetProviderResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDisableAcpRegistryProviderRpc = Rpc.make(
  WS_METHODS.serverDisableAcpRegistryProvider,
  {
    payload: AcpRegistryDisableProviderInput,
    success: AcpRegistryDisableProviderResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  },
);

const WsServerLogoutAcpRegistryRpc = Rpc.make(WS_METHODS.serverLogoutAcpRegistry, {
  payload: AcpRegistryLogoutInput,
  success: AcpRegistryLogoutResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerGatewayLoginRpc = Rpc.make(WS_METHODS.serverGatewayLogin, {
  payload: GatewayLoginInput,
  success: GatewayLoginResult,
  error: Schema.Union([GatewayLoginError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerNoexpLoginRpc = Rpc.make(WS_METHODS.serverNoexpLogin, {
  payload: GatewayLoginInput,
  success: GatewayLoginResult,
  error: Schema.Union([GatewayLoginError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerNoexpKeyLoginRpc = Rpc.make(WS_METHODS.serverNoexpKeyLogin, {
  payload: GatewayKeyLoginInput,
  success: GatewayLoginResult,
  error: Schema.Union([GatewayLoginError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerNoexpSetCustomModelsRpc = Rpc.make(WS_METHODS.serverNoexpSetCustomModels, {
  payload: GatewaySetCustomModelsInput,
  success: GatewaySetCustomModelsResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerNoexpLogoutRpc = Rpc.make(WS_METHODS.serverNoexpLogout, {
  payload: GatewaySelector,
  success: GatewayLogoutResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerNoexpStatusRpc = Rpc.make(WS_METHODS.serverNoexpStatus, {
  payload: GatewaySelector,
  success: GatewayStatusResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGatewaySetCustomModelsRpc = Rpc.make(WS_METHODS.serverGatewaySetCustomModels, {
  payload: GatewaySetCustomModelsInput,
  success: GatewaySetCustomModelsResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGatewayKeyLoginRpc = Rpc.make(WS_METHODS.serverGatewayKeyLogin, {
  payload: GatewayKeyLoginInput,
  success: GatewayLoginResult,
  error: Schema.Union([GatewayLoginError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGatewayLogoutRpc = Rpc.make(WS_METHODS.serverGatewayLogout, {
  payload: GatewaySelector,
  success: GatewayLogoutResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGatewayDeviceStartRpc = Rpc.make(WS_METHODS.serverGatewayDeviceStart, {
  payload: GatewayDeviceStartInput,
  success: GatewayDeviceStartResult,
  error: Schema.Union([GatewayLoginError, EnvironmentAuthorizationError]),
});

const WsServerGatewayDevicePollRpc = Rpc.make(WS_METHODS.serverGatewayDevicePoll, {
  payload: GatewayDevicePollInput,
  success: GatewayDevicePollResult,
  error: Schema.Union([GatewayLoginError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGatewayRegisterOptionsRpc = Rpc.make(WS_METHODS.serverGatewayRegisterOptions, {
  payload: GatewayRegisterOptionsInput,
  success: GatewayRegisterOptions,
  error: Schema.Union([GatewayLoginError, EnvironmentAuthorizationError]),
});

const WsServerGatewaySendVerifyCodeRpc = Rpc.make(WS_METHODS.serverGatewaySendVerifyCode, {
  payload: GatewaySendVerifyCodeInput,
  success: GatewaySendVerifyCodeResult,
  error: Schema.Union([GatewayLoginError, EnvironmentAuthorizationError]),
});

const WsServerGatewayRegisterRpc = Rpc.make(WS_METHODS.serverGatewayRegister, {
  payload: GatewayRegisterInput,
  success: GatewayLoginResult,
  error: Schema.Union([GatewayLoginError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGatewayStatusRpc = Rpc.make(WS_METHODS.serverGatewayStatus, {
  payload: GatewaySelector,
  success: GatewayStatusResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGetGlobalInstructionsRpc = Rpc.make(WS_METHODS.serverGetGlobalInstructions, {
  payload: Schema.Struct({}),
  success: GlobalInstructionsResult,
  error: Schema.Union([GlobalInstructionsError, EnvironmentAuthorizationError]),
});

const WsServerWriteGlobalInstructionsRpc = Rpc.make(WS_METHODS.serverWriteGlobalInstructions, {
  payload: GlobalInstructionsWriteInput,
  success: GlobalInstructionsFile,
  error: Schema.Union([GlobalInstructionsError, EnvironmentAuthorizationError]),
});

const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetHostResourcesRpc = Rpc.make(WS_METHODS.serverGetHostResources, {
  payload: Schema.Struct({}),
  success: HostResourcesSnapshot,
  error: EnvironmentAuthorizationError,
});

const WsServerGetProcessResourceHistoryRpc = Rpc.make(WS_METHODS.serverGetProcessResourceHistory, {
  payload: ServerProcessResourceHistoryInput,
  success: ServerProcessResourceHistoryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetResourceTelemetryHistoryRpc = Rpc.make(
  WS_METHODS.serverGetResourceTelemetryHistory,
  {
    payload: ResourceTelemetryHistoryInput,
    success: ResourceTelemetryHistory,
    error: EnvironmentAuthorizationError,
  },
);

const WsServerRetryResourceTelemetryRpc = Rpc.make(WS_METHODS.serverRetryResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetryRetryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerListTextGeneratorModelsRpc = Rpc.make(WS_METHODS.serverListTextGeneratorModels, {
  payload: ListTextGeneratorModelsInput,
  success: ListTextGeneratorModelsResult,
  error: Schema.Union([TextGeneratorError, EnvironmentAuthorizationError]),
});

const WsServerPrepareTriageRpc = Rpc.make(WS_METHODS.serverPrepareTriage, {
  payload: ServerPrepareTriageInput,
  success: ServerPrepareTriageResult,
  error: Schema.Union([ServerPrepareTriageError, EnvironmentAuthorizationError]),
});

const WsServerGetUsageSummaryRpc = Rpc.make(WS_METHODS.serverGetUsageSummary, {
  payload: UsageSummaryInput,
  success: UsageSummary,
  error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
});

const WsServerRefreshUsageRatesRpc = Rpc.make(WS_METHODS.serverRefreshUsageRates, {
  payload: Schema.Struct({}),
  success: UsagePricing,
  error: EnvironmentAuthorizationError,
});

const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
  error: EnvironmentAuthorizationError,
});

const WsCloudGetRelayClientStatusRpc = Rpc.make(WS_METHODS.cloudGetRelayClientStatus, {
  payload: Schema.Struct({}),
  success: RelayClientStatusSchema,
  error: EnvironmentAuthorizationError,
});

const WsCloudInstallRelayClientRpc = Rpc.make(WS_METHODS.cloudInstallRelayClient, {
  payload: Schema.Struct({}),
  success: RelayClientInstallProgressEventSchema,
  error: Schema.Union([RelayClientInstallFailedError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsServerReportClientActivityRpc = Rpc.make(WS_METHODS.serverReportClientActivity, {
  payload: ClientActivityReportInput,
  error: EnvironmentAuthorizationError,
});

const PullRequestRpcError = Schema.Union([
  PullRequestUnavailableError,
  PullRequestOperationError,
  EnvironmentAuthorizationError,
]);

const WsPullRequestsListRpc = Rpc.make(WS_METHODS.pullRequestsList, {
  payload: PullRequestListInput,
  success: PullRequestListResult,
  error: PullRequestRpcError,
});

// GitHub line counts cost 40-60% of the listing read; fetch separately so rows arrive first.
const WsPullRequestsListStatsRpc = Rpc.make(WS_METHODS.pullRequestsListStats, {
  payload: PullRequestListStatsInput,
  success: PullRequestListStatsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsFilterOptionsRpc = Rpc.make(WS_METHODS.pullRequestsFilterOptions, {
  payload: PullRequestFilterOptionsInput,
  success: PullRequestFilterOptions,
  error: PullRequestRpcError,
});

const WsPullRequestsRoutingRpc = Rpc.make(WS_METHODS.pullRequestsRouting, {
  payload: PullRequestRef,
  success: PullRequestRoutingResult,
  error: PullRequestRpcError,
});

const WsPullRequestsRoutingIdentityRpc = Rpc.make(WS_METHODS.pullRequestsRoutingIdentity, {
  payload: PullRequestRoutingIdentityInput,
  success: PullRequestRoutingIdentityResult,
  error: PullRequestRpcError,
});

const WsPullRequestsSummaryRpc = Rpc.make(WS_METHODS.pullRequestsSummary, {
  payload: PullRequestRef,
  success: PullRequestSummary,
  error: PullRequestRpcError,
});

const WsPullRequestsStackRpc = Rpc.make(WS_METHODS.pullRequestsStack, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestStack),
  error: PullRequestRpcError,
});

const WsPullRequestsLinkedThreadsRpc = Rpc.make(WS_METHODS.pullRequestsLinkedThreads, {
  payload: PullRequestRef,
  success: PullRequestLinkedThreadsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsDetailRpc = Rpc.make(WS_METHODS.pullRequestsDetail, {
  payload: PullRequestRef,
  success: PullRequestDetail,
  error: PullRequestRpcError,
});

const WsPullRequestsPreviewRpc = Rpc.make(WS_METHODS.pullRequestsPreview, {
  payload: PullRequestRef,
  success: PullRequestPreview,
  error: PullRequestRpcError,
});

const WsPullRequestsChecksRpc = Rpc.make(WS_METHODS.pullRequestsChecks, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestChecks),
  error: PullRequestRpcError,
});

const WsPullRequestsActivityRpc = Rpc.make(WS_METHODS.pullRequestsActivity, {
  payload: PullRequestRef,
  success: PullRequestActivity,
  error: PullRequestRpcError,
});

const WsPullRequestsReviewGuideRpc = Rpc.make(WS_METHODS.pullRequestsReviewGuide, {
  payload: PullRequestRef,
  success: PullRequestReviewGuideResult,
  error: PullRequestRpcError,
});

const WsPullRequestsGenerateReviewGuideRpc = Rpc.make(WS_METHODS.pullRequestsGenerateReviewGuide, {
  payload: PullRequestRef,
  success: PullRequestReviewGuideResult,
  error: PullRequestRpcError,
});

const WsPullRequestsThreadCommentsRpc = Rpc.make(WS_METHODS.pullRequestsThreadComments, {
  payload: PullRequestThreadCommentsInput,
  success: PullRequestThreadCommentsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsDiffFileContentsRpc = Rpc.make(WS_METHODS.pullRequestsDiffFileContents, {
  payload: PullRequestDiffFileContentsInput,
  success: PullRequestDiffFileContentsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsFilesViewedRpc = Rpc.make(WS_METHODS.pullRequestsFilesViewed, {
  payload: PullRequestRef,
  success: PullRequestFilesViewedResult,
  error: PullRequestRpcError,
});

const WsPullRequestsChangeBreakdownRpc = Rpc.make(WS_METHODS.pullRequestsChangeBreakdown, {
  payload: PullRequestRef,
  success: PullRequestChangeBreakdown,
  error: PullRequestRpcError,
});

const WsPullRequestsSetFilesViewedRpc = Rpc.make(WS_METHODS.pullRequestsSetFilesViewed, {
  payload: PullRequestSetFilesViewedInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsRunActionRpc = Rpc.make(WS_METHODS.pullRequestsRunAction, {
  payload: PullRequestActionInput,
  // Undefined unless asked for with replyWithSummary, or when the host's reply lacked it.
  success: Schema.UndefinedOr(PullRequestSummary),
  error: PullRequestRpcError,
});

const WsPullRequestsUpdateRpc = Rpc.make(WS_METHODS.pullRequestsUpdate, {
  payload: PullRequestUpdateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsCommentRpc = Rpc.make(WS_METHODS.pullRequestsComment, {
  payload: PullRequestCommentInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsUpdateCommentRpc = Rpc.make(WS_METHODS.pullRequestsUpdateComment, {
  payload: PullRequestCommentUpdateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSubmitReviewRpc = Rpc.make(WS_METHODS.pullRequestsSubmitReview, {
  payload: PullRequestSubmitReviewInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsReplyToThreadRpc = Rpc.make(WS_METHODS.pullRequestsReplyToThread, {
  payload: PullRequestThreadReplyInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSetThreadResolutionRpc = Rpc.make(WS_METHODS.pullRequestsSetThreadResolution, {
  payload: PullRequestThreadResolutionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSetReactionRpc = Rpc.make(WS_METHODS.pullRequestsSetReaction, {
  payload: PullRequestReactionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsInvalidateRpc = Rpc.make(WS_METHODS.pullRequestsInvalidate, {
  payload: PullRequestInvalidateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsReportStateRpc = Rpc.make(WS_METHODS.pullRequestsReportState, {
  payload: PullRequestReportStateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSubscribeRefreshesRpc = Rpc.make(WS_METHODS.pullRequestsSubscribeRefreshes, {
  payload: PullRequestSubscribeRefreshesInput,
  success: PullRequestRefreshSignal,
  error: EnvironmentAuthorizationError,
  stream: true,
});

// Separate from the refreshes above so linked-thread changes don't refetch forge-backed reads.
const WsPullRequestsSubscribeLinkedThreadRefreshesRpc = Rpc.make(
  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
  {
    payload: Schema.Struct({}),
    success: NonNegativeInt,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

// Fetch reviewer candidates only when the menu opens to avoid unused host requests.
const WsPullRequestsReviewerCandidatesRpc = Rpc.make(WS_METHODS.pullRequestsReviewerCandidates, {
  payload: PullRequestReviewerCandidatesInput,
  success: PullRequestReviewerCandidateList,
  error: PullRequestRpcError,
});

const WsPullRequestsRequestReviewersRpc = Rpc.make(WS_METHODS.pullRequestsRequestReviewers, {
  payload: PullRequestReviewerRequestInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsLabelCandidatesRpc = Rpc.make(WS_METHODS.pullRequestsLabelCandidates, {
  payload: PullRequestRef,
  success: PullRequestLabelCandidateList,
  error: PullRequestRpcError,
});

const WsPullRequestsSetLabelsRpc = Rpc.make(WS_METHODS.pullRequestsSetLabels, {
  payload: PullRequestLabelChangeInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const IssueRpcError = Schema.Union([
  IssueUnavailableError,
  IssueOperationError,
  EnvironmentAuthorizationError,
]);

const WsIssuesListRpc = Rpc.make(WS_METHODS.issuesList, {
  payload: IssueListInput,
  success: IssueListResult,
  error: IssueRpcError,
});

const WsIssuesDetailRpc = Rpc.make(WS_METHODS.issuesDetail, {
  payload: IssueDetailInput,
  success: IssueDetail,
  error: IssueRpcError,
});

/** Older comments, one page at a time, past the cursor the detail handed over. */
const WsIssuesLinkedThreadsRpc = Rpc.make(WS_METHODS.issuesLinkedThreads, {
  payload: ThreadIssueKey,
  success: IssueLinkedThreadsResult,
  error: IssueRpcError,
});

const WsIssuesCommentsRpc = Rpc.make(WS_METHODS.issuesComments, {
  payload: IssueCommentsPageInput,
  success: IssueCommentsPage,
  error: IssueRpcError,
});

const WsIssuesTemplatesRpc = Rpc.make(WS_METHODS.issuesTemplates, {
  payload: IssueScopeRef,
  success: IssueTemplateList,
  error: IssueRpcError,
});

/** Read when a label or assignee picker opens, not with every issue. */
const WsIssuesCandidatesRpc = Rpc.make(WS_METHODS.issuesCandidates, {
  payload: IssueCandidatesInput,
  success: IssueCandidates,
  error: IssueRpcError,
});

const WsIssuesCreateRpc = Rpc.make(WS_METHODS.issuesCreate, {
  payload: IssueCreateInput,
  success: IssueCreateResult,
  error: IssueRpcError,
});

const WsIssuesCommentRpc = Rpc.make(WS_METHODS.issuesComment, {
  payload: IssueCommentInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const WsIssuesUpdateRpc = Rpc.make(WS_METHODS.issuesUpdate, {
  payload: IssueUpdateInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const WsIssuesSetStateRpc = Rpc.make(WS_METHODS.issuesSetState, {
  payload: IssueSetStateInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const WsIssuesReactRpc = Rpc.make(WS_METHODS.issuesReact, {
  payload: IssueReactionInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const IssueTrackerRpcError = Schema.Union([
  IssueTrackerConnectionError,
  EnvironmentAuthorizationError,
]);

const WsBotTemplatesListRpc = Rpc.make(WS_METHODS.botTemplatesList, {
  payload: BotTemplateListInput,
  success: BotTemplateListResult,
  error: BotTemplateError,
});

const WsBotTemplatesGetRpc = Rpc.make(WS_METHODS.botTemplatesGet, {
  payload: BotTemplateGetInput,
  success: BotTemplate,
  error: BotTemplateError,
});

const WsBotTemplatesGetVersionRpc = Rpc.make(WS_METHODS.botTemplatesGetVersion, {
  payload: BotTemplateGetVersionInput,
  success: BotTemplateVersion,
  error: BotTemplateError,
});

const WsBotTemplatesListVersionsRpc = Rpc.make(WS_METHODS.botTemplatesListVersions, {
  payload: BotTemplateListVersionsInput,
  success: BotTemplateListVersionsResult,
  error: BotTemplateError,
});

const WsBotTemplatesCreateRpc = Rpc.make(WS_METHODS.botTemplatesCreate, {
  payload: BotTemplateCreateInput,
  success: BotTemplate,
  error: BotTemplateError,
});

const WsBotTemplatesUpdateRpc = Rpc.make(WS_METHODS.botTemplatesUpdate, {
  payload: BotTemplateUpdateInput,
  success: BotTemplate,
  error: BotTemplateError,
});

const WsBotTemplatesCloneRpc = Rpc.make(WS_METHODS.botTemplatesClone, {
  payload: BotTemplateCloneInput,
  success: BotTemplate,
  error: BotTemplateError,
});

const WsBotTemplatesRemoveRpc = Rpc.make(WS_METHODS.botTemplatesRemove, {
  payload: BotTemplateRemoveInput,
  success: BotTemplateRemoveResult,
  error: BotTemplateError,
});

const WsBotTemplatesRestoreRpc = Rpc.make(WS_METHODS.botTemplatesRestore, {
  payload: BotTemplateRestoreInput,
  success: BotTemplate,
  error: BotTemplateError,
});

const WsBotTemplatesImportDirectoryRpc = Rpc.make(WS_METHODS.botTemplatesImportDirectory, {
  payload: BotTemplateImportDirectoryInput,
  success: BotTemplateImportDirectoryResult,
  error: BotTemplateError,
});

const WsBotTemplatesExportDirectoryRpc = Rpc.make(WS_METHODS.botTemplatesExportDirectory, {
  payload: BotTemplateExportDirectoryInput,
  success: BotTemplateExportDirectoryResult,
  error: BotTemplateError,
});

const WsBotsListRpc = Rpc.make(WS_METHODS.botsList, {
  payload: BotListInput,
  success: BotListResult,
  error: RoomError,
});

const WsBotsGetRpc = Rpc.make(WS_METHODS.botsGet, {
  payload: BotGetInput,
  success: Bot,
  error: RoomError,
});

const WsBotsCreateRpc = Rpc.make(WS_METHODS.botsCreate, {
  payload: BotCreateInput,
  success: Bot,
  error: RoomError,
});

const WsBotsUpdateRpc = Rpc.make(WS_METHODS.botsUpdate, {
  payload: BotUpdateInput,
  success: Bot,
  error: RoomError,
});

const WsBotsRemoveRpc = Rpc.make(WS_METHODS.botsRemove, {
  payload: BotRemoveInput,
  success: BotRemoveResult,
  error: RoomError,
});

const WsBotsRestoreRpc = Rpc.make(WS_METHODS.botsRestore, {
  payload: BotRestoreInput,
  success: Bot,
  error: RoomError,
});

const WsBotsPreviewUpgradeRpc = Rpc.make(WS_METHODS.botsPreviewUpgrade, {
  payload: BotPreviewUpgradeInput,
  success: RoomMemberUpgradePreview,
  error: RoomError,
});

const WsBotsUpgradeRpc = Rpc.make(WS_METHODS.botsUpgrade, {
  payload: BotUpgradeInput,
  success: Bot,
  error: RoomError,
});

const WsBotsListNotesRpc = Rpc.make(WS_METHODS.botsListNotes, {
  payload: BotListNotesInput,
  success: BotListNotesResult,
  error: RoomError,
});

const WsBotsAddNoteRpc = Rpc.make(WS_METHODS.botsAddNote, {
  payload: BotAddNoteInput,
  success: BotNote,
  error: RoomError,
});

const WsBotsUpdateNoteRpc = Rpc.make(WS_METHODS.botsUpdateNote, {
  payload: BotUpdateNoteInput,
  success: BotNote,
  error: RoomError,
});

const WsBotsRemoveNoteRpc = Rpc.make(WS_METHODS.botsRemoveNote, {
  payload: BotRemoveNoteInput,
  success: Schema.Boolean,
  error: RoomError,
});

const WsBotsSendMessageRpc = Rpc.make(WS_METHODS.botsSendMessage, {
  payload: BotSendMessageInput,
  success: BotSendMessageResult,
  error: RoomError,
});

const WsBotsRotateSessionRpc = Rpc.make(WS_METHODS.botsRotateSession, {
  payload: BotRotateSessionInput,
  success: BotRotateSessionResult,
  error: RoomError,
});

const WsRoomsAddBotMemberRpc = Rpc.make(WS_METHODS.roomsAddBotMember, {
  payload: RoomAddBotMemberInput,
  success: RoomMemberInstance,
  error: RoomError,
});

const WsDispatchBindRpc = Rpc.make(WS_METHODS.dispatchBind, {
  payload: DispatchBindInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchLaunchRpc = Rpc.make(WS_METHODS.dispatchLaunch, {
  payload: DispatchLaunchInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchFollowUpRpc = Rpc.make(WS_METHODS.dispatchFollowUp, {
  payload: DispatchFollowUpInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchShowRpc = Rpc.make(WS_METHODS.dispatchShow, {
  payload: DispatchShowInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchCancelRpc = Rpc.make(WS_METHODS.dispatchCancel, {
  payload: DispatchCancelInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchAnswerRpc = Rpc.make(WS_METHODS.dispatchAnswer, {
  payload: DispatchAnswerInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchAcceptRpc = Rpc.make(WS_METHODS.dispatchAccept, {
  payload: DispatchAcceptInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchMergeRpc = Rpc.make(WS_METHODS.dispatchMerge, {
  payload: DispatchMergeInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchCloseRpc = Rpc.make(WS_METHODS.dispatchClose, {
  payload: DispatchCloseInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchStopRpc = Rpc.make(WS_METHODS.dispatchStop, {
  payload: DispatchStopInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchInputsRpc = Rpc.make(WS_METHODS.dispatchInputs, {
  payload: DispatchInputsInput,
  success: DispatchInputsResult,
  error: DispatchError,
});

const WsDispatchInputAdminRpc = Rpc.make(WS_METHODS.dispatchInputAdmin, {
  payload: DispatchInputAdminInput,
  success: DispatchInputsResult,
  error: DispatchError,
});

const WsDispatchReceiptsRpc = Rpc.make(WS_METHODS.dispatchReceipts, {
  payload: DispatchReceiptsInput,
  success: DispatchReceiptsResult,
  error: DispatchError,
});

const WsDispatchWaitRpc = Rpc.make(WS_METHODS.dispatchWait, {
  payload: DispatchWaitInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsDispatchSignalRpc = Rpc.make(WS_METHODS.dispatchSignal, {
  payload: DispatchSignalInput,
  success: DispatchShowResult,
  error: DispatchError,
});

const WsRoomsListBotsRpc = Rpc.make(WS_METHODS.roomsListBots, {
  payload: Schema.Struct({}),
  success: RoomListBotsResult,
  error: RoomError,
});

const WsRoomsCreateBotRpc = Rpc.make(WS_METHODS.roomsCreateBot, {
  payload: RoomCreateBotInput,
  success: RoomBot,
  error: RoomError,
});

const WsRoomsUpdateBotRpc = Rpc.make(WS_METHODS.roomsUpdateBot, {
  payload: RoomUpdateBotInput,
  success: RoomBot,
  error: RoomError,
});

const WsRoomsListRpc = Rpc.make(WS_METHODS.roomsList, {
  payload: Schema.Struct({}),
  success: RoomListResult,
  error: RoomError,
});

const WsRoomsGetRpc = Rpc.make(WS_METHODS.roomsGet, {
  payload: RoomGetInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsCreateRpc = Rpc.make(WS_METHODS.roomsCreate, {
  payload: RoomCreateInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsAddMemberRpc = Rpc.make(WS_METHODS.roomsAddMember, {
  payload: RoomAddMemberInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsRemoveMemberRpc = Rpc.make(WS_METHODS.roomsRemoveMember, {
  payload: RoomRemoveMemberInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsBindProjectRpc = Rpc.make(WS_METHODS.roomsBindProject, {
  payload: RoomBindProjectInput,
  success: RoomBindProjectResult,
  error: RoomError,
});

const WsRoomsAddFolderRpc = Rpc.make(WS_METHODS.roomsAddFolder, {
  payload: RoomFolderInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsRemoveFolderRpc = Rpc.make(WS_METHODS.roomsRemoveFolder, {
  payload: RoomFolderInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsSummonRpc = Rpc.make(WS_METHODS.roomsSummon, {
  payload: RoomSummonInput,
  success: RoomSummonResult,
  error: RoomError,
});

const WsRoomsPostMessageRpc = Rpc.make(WS_METHODS.roomsPostMessage, {
  payload: RoomPostMessageInput,
  success: RoomPostMessageResult,
  error: RoomError,
});

const WsRoomsStopRpc = Rpc.make(WS_METHODS.roomsStop, {
  payload: RoomStopInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsArchiveRpc = Rpc.make(WS_METHODS.roomsArchive, {
  payload: RoomArchiveInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsUnarchiveRpc = Rpc.make(WS_METHODS.roomsUnarchive, {
  payload: RoomArchiveInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsDeleteRpc = Rpc.make(WS_METHODS.roomsDelete, {
  payload: RoomDeleteInput,
  success: RoomDeleteResult,
  error: RoomError,
});

const WsRoomsResumeRpc = Rpc.make(WS_METHODS.roomsResume, {
  payload: RoomResumeInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsAcceptPendingRpc = Rpc.make(WS_METHODS.roomsAcceptPending, {
  payload: RoomAcceptPendingInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsTimelineRpc = Rpc.make(WS_METHODS.roomsTimeline, {
  payload: RoomTimelineInput,
  success: RoomTimeline,
  error: RoomError,
});

const WsRoomsTasksListRpc = Rpc.make(WS_METHODS.roomsTasksList, {
  payload: RoomTaskListInput,
  success: RoomTaskListResult,
  error: RoomTaskLedgerError,
});

const WsRoomsTasksCreateRpc = Rpc.make(WS_METHODS.roomsTasksCreate, {
  payload: RoomTaskCreateInput,
  success: RoomTaskMutationResult,
  error: RoomTaskLedgerError,
});

const WsRoomsTasksUpdateRpc = Rpc.make(WS_METHODS.roomsTasksUpdate, {
  payload: RoomTaskUpdateInput,
  success: RoomTaskMutationResult,
  error: RoomTaskLedgerError,
});

const WsRoomsTasksClaimRpc = Rpc.make(WS_METHODS.roomsTasksClaim, {
  payload: RoomTaskClaimInput,
  success: RoomTaskMutationResult,
  error: RoomTaskLedgerError,
});

const WsRoomsDecisionsListRpc = Rpc.make(WS_METHODS.roomsDecisionsList, {
  payload: RoomDecisionListInput,
  success: RoomDecisionListResult,
  error: RoomTaskLedgerError,
});

const WsRoomsDecisionsCreateRpc = Rpc.make(WS_METHODS.roomsDecisionsCreate, {
  payload: RoomDecisionCreateInput,
  success: RoomDecisionMutationResult,
  error: RoomTaskLedgerError,
});

const WsRoomsDecisionsAnswerRpc = Rpc.make(WS_METHODS.roomsDecisionsAnswer, {
  payload: RoomDecisionAnswerInput,
  success: RoomDecisionMutationResult,
  error: RoomTaskLedgerError,
});

/**
 * The context panel's read model: P64's stored summary, the pin board, the derived work ledger and
 * the last session rotation per member. The summary stays bounded by its server-side byte budget,
 * so rendering it never walks the room's whole message history.
 */
export const RoomContextInput = Schema.Struct({ roomId: RoomId });
export type RoomContextInput = typeof RoomContextInput.Type;

export const RoomSummaryWatermark = Schema.Struct({
  messageCount: NonNegativeInt,
  lastMessageId: Schema.NullOr(Schema.String),
});
export type RoomSummaryWatermark = typeof RoomSummaryWatermark.Type;

export const RoomStoredSummary = Schema.Struct({
  roomId: RoomId,
  text: Schema.String,
  bytes: NonNegativeInt,
  coveredMessageBytes: NonNegativeInt,
  watermark: RoomSummaryWatermark,
  pointers: Schema.Array(Schema.String),
  generatedAt: IsoDateTime,
});
export type RoomStoredSummary = typeof RoomStoredSummary.Type;

export const RoomPinLimits = Schema.Struct({
  maxCount: NonNegativeInt,
  maxTextBytes: NonNegativeInt,
  maxBytes: NonNegativeInt,
});
export type RoomPinLimits = typeof RoomPinLimits.Type;

export const RoomPinBoard = Schema.Struct({
  pins: Schema.Array(RoomPin),
  limits: RoomPinLimits,
});
export type RoomPinBoard = typeof RoomPinBoard.Type;

export const RoomMemberRotation = Schema.Struct({
  memberId: RoomMemberId,
  rotationCount: NonNegativeInt,
  lastRotationAt: IsoDateTime,
});
export type RoomMemberRotation = typeof RoomMemberRotation.Type;

export const RoomContextOverview = Schema.Struct({
  summary: Schema.NullOr(RoomStoredSummary),
  pins: RoomPinBoard,
  ledger: RoomWorkLedger,
  rotations: Schema.Array(RoomMemberRotation),
  /** UTF-8 bytes of the deterministic context block, when the server reports it. */
  contextBlockBytes: Schema.optionalKey(Schema.Number),
  /** Items dropped from that block to fit its byte budget. */
  droppedItems: Schema.optionalKey(Schema.Number),
});
export type RoomContextOverview = typeof RoomContextOverview.Type;

export const RoomRebuildSummaryInput = RoomContextInput;
export type RoomRebuildSummaryInput = typeof RoomRebuildSummaryInput.Type;

export const RoomRebuildSummaryResult = Schema.NullOr(RoomStoredSummary);
export type RoomRebuildSummaryResult = typeof RoomRebuildSummaryResult.Type;

export const RoomRotateMemberSessionInput = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
});
export type RoomRotateMemberSessionInput = typeof RoomRotateMemberSessionInput.Type;

export const RoomMemberSessionRotation = Schema.Struct({
  memberId: RoomMemberId,
  wakesSinceRotation: NonNegativeInt,
  deliveredBytesSinceRotation: NonNegativeInt,
  rotationCount: NonNegativeInt,
  lastRotationAt: Schema.NullOr(IsoDateTime),
});
export type RoomMemberSessionRotation = typeof RoomMemberSessionRotation.Type;

export const RoomPinAddInput = Schema.Struct({ roomId: RoomId, text: Schema.String });
export type RoomPinAddInput = typeof RoomPinAddInput.Type;

export const RoomPinRemoveInput = Schema.Struct({
  roomId: RoomId,
  pinId: Schema.String.check(Schema.isMinLength(1)),
});
export type RoomPinRemoveInput = typeof RoomPinRemoveInput.Type;

export const RoomBotNotesInput = Schema.Struct({ botId: BotId });
export type RoomBotNotesInput = typeof RoomBotNotesInput.Type;

export const RoomBotNotesResult = Schema.Struct({ notes: Schema.Array(RoomBotNote) });
export type RoomBotNotesResult = typeof RoomBotNotesResult.Type;

export const RoomBotNoteAddInput = Schema.Struct({ botId: BotId, text: Schema.String });
export type RoomBotNoteAddInput = typeof RoomBotNoteAddInput.Type;

export const RoomBotNoteUpdateInput = Schema.Struct({
  botId: BotId,
  noteId: Schema.String.check(Schema.isMinLength(1)),
  text: Schema.String,
});
export type RoomBotNoteUpdateInput = typeof RoomBotNoteUpdateInput.Type;

export const RoomBotNoteRemoveInput = Schema.Struct({
  botId: BotId,
  noteId: Schema.String.check(Schema.isMinLength(1)),
});
export type RoomBotNoteRemoveInput = typeof RoomBotNoteRemoveInput.Type;

const WsRoomsContextRpc = Rpc.make(WS_METHODS.roomsContext, {
  payload: RoomContextInput,
  success: RoomContextOverview,
  error: RoomError,
});

const WsRoomsRebuildSummaryRpc = Rpc.make(WS_METHODS.roomsRebuildSummary, {
  payload: RoomRebuildSummaryInput,
  success: RoomRebuildSummaryResult,
  error: RoomError,
});

const WsRoomsRotateMemberSessionRpc = Rpc.make(WS_METHODS.roomsRotateMemberSession, {
  payload: RoomRotateMemberSessionInput,
  success: RoomMemberSessionRotation,
  error: RoomError,
});

const WsRoomsBotNotesRpc = Rpc.make(WS_METHODS.roomsBotNotes, {
  payload: RoomBotNotesInput,
  success: RoomBotNotesResult,
  error: RoomError,
});

const WsRoomsAddPinRpc = Rpc.make(WS_METHODS.roomsAddPin, {
  payload: RoomPinAddInput,
  success: RoomPinBoard,
  error: RoomError,
});

const WsRoomsRemovePinRpc = Rpc.make(WS_METHODS.roomsRemovePin, {
  payload: RoomPinRemoveInput,
  success: RoomPinBoard,
  error: RoomError,
});

const WsRoomsAddBotNoteRpc = Rpc.make(WS_METHODS.roomsAddBotNote, {
  payload: RoomBotNoteAddInput,
  success: RoomBotNote,
  error: RoomError,
});

const WsRoomsUpdateBotNoteRpc = Rpc.make(WS_METHODS.roomsUpdateBotNote, {
  payload: RoomBotNoteUpdateInput,
  success: RoomBotNote,
  error: RoomError,
});

const WsRoomsRemoveBotNoteRpc = Rpc.make(WS_METHODS.roomsRemoveBotNote, {
  payload: RoomBotNoteRemoveInput,
  success: Schema.Boolean,
  error: RoomError,
});

const WsRoomsUpdateMemberHeartbeatRpc = Rpc.make(WS_METHODS.roomsUpdateMemberHeartbeat, {
  payload: RoomUpdateMemberHeartbeatInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsRunHeartbeatNowRpc = Rpc.make(WS_METHODS.roomsRunHeartbeatNow, {
  payload: RoomRunHeartbeatNowInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsWakeMemberRpc = Rpc.make(WS_METHODS.roomsWakeMember, {
  payload: RoomWakeMemberInput,
  success: RoomWakeMemberResult,
  error: RoomError,
});

const WsRoomsInstantiateMemberRpc = Rpc.make(WS_METHODS.roomsInstantiateMember, {
  payload: RoomInstantiateMemberInput,
  success: RoomMemberInstance,
  error: RoomError,
});

const WsRoomsUpdateMemberInstanceRpc = Rpc.make(WS_METHODS.roomsUpdateMemberInstance, {
  payload: RoomUpdateMemberInstanceInput,
  success: RoomMemberInstance,
  error: RoomError,
});

const WsRoomsPreviewMemberUpgradeRpc = Rpc.make(WS_METHODS.roomsPreviewMemberUpgrade, {
  payload: RoomPreviewMemberUpgradeInput,
  success: RoomMemberUpgradePreview,
  error: RoomError,
});

const WsRoomsUpgradeMemberInstanceRpc = Rpc.make(WS_METHODS.roomsUpgradeMemberInstance, {
  payload: RoomUpgradeMemberInstanceInput,
  success: RoomMemberInstance,
  error: RoomError,
});

const WsRoomsRemoveMemberInstanceRpc = Rpc.make(WS_METHODS.roomsRemoveMemberInstance, {
  payload: RoomRemoveMemberInstanceInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsSetFolderAccessRpc = Rpc.make(WS_METHODS.roomsSetFolderAccess, {
  payload: RoomSetFolderAccessInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsUpdateOrchestrationRpc = Rpc.make(WS_METHODS.roomsUpdateOrchestration, {
  payload: RoomUpdateOrchestrationInput,
  success: RoomSummary,
  error: RoomError,
});

const WsRoomsListMemberNotesRpc = Rpc.make(WS_METHODS.roomsListMemberNotes, {
  payload: RoomListMemberNotesInput,
  success: RoomListMemberNotesResult,
  error: RoomError,
});

const WsRoomsAddMemberNoteRpc = Rpc.make(WS_METHODS.roomsAddMemberNote, {
  payload: RoomAddMemberNoteInput,
  success: RoomInstanceNote,
  error: RoomError,
});

const WsRoomsUpdateMemberNoteRpc = Rpc.make(WS_METHODS.roomsUpdateMemberNote, {
  payload: RoomUpdateMemberNoteInput,
  success: RoomInstanceNote,
  error: RoomError,
});

const WsRoomsRemoveMemberNoteRpc = Rpc.make(WS_METHODS.roomsRemoveMemberNote, {
  payload: RoomRemoveMemberNoteInput,
  success: Schema.Boolean,
  error: RoomError,
});

/** Every standalone tracker this server ships, each with its connection probed afresh. */
const WsIssueTrackersListRpc = Rpc.make(WS_METHODS.issueTrackersList, {
  payload: Schema.Struct({}),
  success: IssueTrackerConnectionList,
  error: IssueTrackerRpcError,
});

/**
 * Verifies the credential against the tracker before storing it; the result is the new status.
 * A null token disconnects, which also unbinds every project that pointed at the tracker.
 */
const WsIssueTrackersConnectRpc = Rpc.make(WS_METHODS.issueTrackersConnect, {
  payload: IssueTrackerConnectInput,
  success: IssueTrackerConnection,
  error: IssueTrackerRpcError,
});

const WsIssueTrackersBindProjectRpc = Rpc.make(WS_METHODS.issueTrackersBindProject, {
  payload: IssueTrackerBindProjectInput,
  success: Schema.Void,
  error: IssueTrackerRpcError,
});

const WsSourceControlLookupRepositoryRpc = Rpc.make(WS_METHODS.sourceControlLookupRepository, {
  payload: SourceControlRepositoryLookupInput,
  success: SourceControlRepositoryInfo,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsSourceControlCloneRepositoryRpc = Rpc.make(WS_METHODS.sourceControlCloneRepository, {
  payload: SourceControlCloneRepositoryInput,
  success: SourceControlCloneRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

// Starts a device-flow sign-in the server finishes on its own, so a client can leave meanwhile.
const WsSourceControlSignInStartRpc = Rpc.make(WS_METHODS.sourceControlSignInStart, {
  payload: SourceControlSignInInput,
  success: SourceControlSignInPrompt,
  error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
});

// Resolves when the sign-in `signInStart` began ends, however long the user takes.
const WsSourceControlSignInWaitRpc = Rpc.make(WS_METHODS.sourceControlSignInWait, {
  payload: SourceControlSignInInput,
  success: SourceControlSignInResult,
  error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
});

// Ends the sign-in `signInStart` began, so approving the code afterwards signs nothing in.
const WsSourceControlSignInCancelRpc = Rpc.make(WS_METHODS.sourceControlSignInCancel, {
  payload: SourceControlSignInInput,
  success: Schema.Void,
  error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
});

const WsSourceControlAppAccessRpc = Rpc.make(WS_METHODS.sourceControlAppAccess, {
  payload: SourceControlAppAccessInput,
  success: SourceControlAppAccess,
  error: EnvironmentAuthorizationError,
});

// False when the server's forge account has not starred the repository or the forge cannot say.
const WsSourceControlStarredRpc = Rpc.make(WS_METHODS.sourceControlStarred, {
  payload: SourceControlStarredInput,
  success: Schema.Boolean,
  error: EnvironmentAuthorizationError,
});

// Stars the repository as the server's forge account. False when the forge refused or cannot star.
const WsSourceControlStarRpc = Rpc.make(WS_METHODS.sourceControlStar, {
  payload: SourceControlStarredInput,
  success: Schema.Boolean,
  error: EnvironmentAuthorizationError,
});

// Returns when the project exists and cloning starts; progress uses the subscription.
const WsProjectCloneStartRpc = Rpc.make(WS_METHODS.projectCloneStart, {
  payload: ProjectCloneStartInput,
  success: ProjectCloneStartResult,
  error: Schema.Union([
    SourceControlRepositoryError,
    OrchestrationDispatchCommandError,
    EnvironmentAuthorizationError,
  ]),
});

const WsProjectCloneCancelRpc = Rpc.make(WS_METHODS.projectCloneCancel, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: EnvironmentAuthorizationError,
});

const WsProjectCloneRetryRpc = Rpc.make(WS_METHODS.projectCloneRetry, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsSubscribeProjectClonesRpc = Rpc.make(WS_METHODS.subscribeProjectClones, {
  payload: ProjectCloneSubscribeInput,
  success: ProjectCloneListEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSourceControlPublishRepositoryRpc = Rpc.make(WS_METHODS.sourceControlPublishRepository, {
  payload: SourceControlPublishRepositoryInput,
  success: SourceControlPublishRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsProjectsSearchEntriesRpc = Rpc.make(WS_METHODS.projectsSearchEntries, {
  payload: ProjectSearchEntriesInput,
  success: ProjectSearchEntriesResult,
  error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsSearchContentsRpc = Rpc.make(WS_METHODS.projectsSearchContents, {
  payload: ProjectSearchContentsInput,
  success: ProjectSearchContentsResult,
  error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
});

const WsProjectsListEntriesRpc = Rpc.make(WS_METHODS.projectsListEntries, {
  payload: ProjectListEntriesInput,
  success: ProjectListEntriesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsListIgnoredFilesRpc = Rpc.make(WS_METHODS.projectsListIgnoredFiles, {
  payload: ProjectListIgnoredFilesInput,
  success: ProjectListIgnoredFilesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsReadFileRpc = Rpc.make(WS_METHODS.projectsReadFile, {
  payload: ProjectReadFileInput,
  success: ProjectReadFileResult,
  error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
});

const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectWriteFileInput,
  success: ProjectWriteFileResult,
  error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
});

const WsProjectsMutateRpc = Rpc.make(WS_METHODS.projectsMutate, {
  payload: ProjectMutation,
  success: Project,
  error: Schema.Union([ProjectMutationError, EnvironmentAuthorizationError]),
});

const WsProjectsEnsureScratchRpc = Rpc.make(WS_METHODS.projectsEnsureScratch, {
  payload: Schema.Struct({}),
  success: ProjectEnsureScratchResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsProjectsCreateNewRpc = Rpc.make(WS_METHODS.projectsCreateNew, {
  payload: ProjectCreateNewInput,
  success: ProjectCreateNewResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsProjectsCreateFromThreadRpc = Rpc.make(WS_METHODS.projectsCreateFromThread, {
  payload: ProjectCreateFromThreadInput,
  success: ProjectCreateFromThreadResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

export const ThreadWorkspaceDestination = Schema.Union([
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({ type: Schema.Literal("scratch") }),
  Schema.Struct({ type: Schema.Literal("directory"), path: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("project-directory"), path: TrimmedNonEmptyString }),
]);
export type ThreadWorkspaceDestination = typeof ThreadWorkspaceDestination.Type;

const WsThreadsMoveWorkspaceRpc = Rpc.make(WS_METHODS.threadsMoveWorkspace, {
  payload: Schema.Struct({
    threadId: ThreadId,
    target: ThreadWorkspaceDestination,
  }),
  success: Schema.Struct({ projectId: ProjectId, cwd: TrimmedNonEmptyString }),
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
});

const WsFilesystemGetMetadataRpc = Rpc.make(WS_METHODS.filesystemGetMetadata, {
  payload: FilesystemGetMetadataInput,
  success: FilesystemGetMetadataResult,
  error: EnvironmentAuthorizationError,
});

const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
});

const WsWorkspaceListFoldersRpc = Rpc.make(WS_METHODS.workspaceListFolders, {
  payload: WorkspaceListFoldersInput,
  success: WorkspaceListFoldersResult,
  error: Schema.Union([WorkspaceFoldersError, EnvironmentAuthorizationError]),
});

const WsWorkspaceScanFoldersRpc = Rpc.make(WS_METHODS.workspaceScanFolders, {
  payload: WorkspaceScanFoldersInput,
  success: WorkspaceScanFoldersResult,
  error: Schema.Union([WorkspaceFoldersError, EnvironmentAuthorizationError]),
});

const WsWorkspaceTaskFolderRpc = Rpc.make(WS_METHODS.workspaceTaskFolder, {
  payload: WorkspaceTaskFolderInput,
  success: WorkspaceTaskFolderResult,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
});

const WsWorkspaceAddTaskFolderRepositoryRpc = Rpc.make(
  WS_METHODS.workspaceAddTaskFolderRepository,
  {
    payload: WorkspaceAddTaskFolderRepositoryInput,
    success: TaskFolder,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  },
);

const WsWorkspaceLayoutCommandsRpc = Rpc.make(WS_METHODS.workspaceLayoutCommands, {
  payload: WorkspaceLayoutCommandsInput,
  success: WorkspaceLayoutCommandsResult,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
});

const WsWorkspaceApproveLayoutCommandsRpc = Rpc.make(WS_METHODS.workspaceApproveLayoutCommands, {
  payload: WorkspaceApproveLayoutCommandsInput,
  success: WorkspaceLayoutCommandsResult,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
});

const WsWorkspaceFolderTrustRpc = Rpc.make(WS_METHODS.workspaceFolderTrust, {
  payload: WorkspaceFolderTrustInput,
  success: FolderTrust,
  error: EnvironmentAuthorizationError,
});

const WsWorkspaceSetFolderTrustRpc = Rpc.make(WS_METHODS.workspaceSetFolderTrust, {
  payload: WorkspaceSetFolderTrustInput,
  success: FolderTrust,
  error: Schema.Union([FolderTrustError, EnvironmentAuthorizationError]),
});

const WsAgentSessionsScanRpc = Rpc.make(WS_METHODS.agentSessionsScan, {
  payload: AgentSessionScanInput,
  success: AgentSessionScanResult,
  error: Schema.Union([AgentSessionScanError, EnvironmentAuthorizationError]),
});

const WsAgentSessionsImportRpc = Rpc.make(WS_METHODS.agentSessionsImport, {
  payload: AgentSessionImportInput,
  success: AgentSessionImportResult,
  error: Schema.Union([
    AgentSessionImportProjectChangedError,
    AgentSessionImportProjectNotFoundError,
    AgentSessionScanError,
    EnvironmentAuthorizationError,
  ]),
});

const WsAssetsCreateUrlRpc = Rpc.make(WS_METHODS.assetsCreateUrl, {
  payload: AssetCreateUrlInput,
  success: AssetCreateUrlResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

const WsAssetsPersistChatAttachmentsRpc = Rpc.make(WS_METHODS.assetsPersistChatAttachments, {
  payload: PersistChatAttachmentsInput,
  success: PersistChatAttachmentsResult,
  error: Schema.Union([PersistChatAttachmentsError, EnvironmentAuthorizationError]),
});

const WsAttachmentsCreateUploadUrlRpc = Rpc.make(WS_METHODS.attachmentsCreateUploadUrl, {
  payload: AttachmentCreateUploadUrlInput,
  success: AttachmentCreateUploadUrlResult,
  error: Schema.Union([AttachmentUploadSigningKeyError, EnvironmentAuthorizationError]),
});

const WsAttachmentsDeleteRpc = Rpc.make(WS_METHODS.attachmentsDelete, {
  payload: AttachmentDeleteInput,
  error: EnvironmentAuthorizationError,
});

const WsMcpAppsCallToolRpc = Rpc.make(WS_METHODS.mcpAppsCallTool, {
  payload: McpAppCallToolInput,
  success: McpAppCallToolResult,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsToolInfoRpc = Rpc.make(WS_METHODS.mcpAppsToolInfo, {
  payload: McpAppToolInfoInput,
  success: McpAppToolInfo,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsUpdateModelContextRpc = Rpc.make(WS_METHODS.mcpAppsUpdateModelContext, {
  payload: McpAppUpdateModelContextInput,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsReadResourceRpc = Rpc.make(WS_METHODS.mcpAppsReadResource, {
  payload: McpAppReadResourceInput,
  success: McpAppReadResourceResult,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsProviderUploadFeedbackRpc = Rpc.make(WS_METHODS.providerUploadFeedback, {
  payload: ProviderUploadFeedbackInput,
  success: ProviderUploadFeedbackResult,
  error: Schema.Union([ProviderUploadFeedbackError, EnvironmentAuthorizationError]),
});

const WsProviderMcpSignInStartRpc = Rpc.make(WS_METHODS.providerMcpSignInStart, {
  payload: ProviderMcpSignInStartInput,
  success: ProviderMcpSignInStartResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsProviderMcpSignInCompleteRpc = Rpc.make(WS_METHODS.providerMcpSignInComplete, {
  payload: ProviderMcpSignInCompleteInput,
  success: ProviderMcpSignInCompleteResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsMcpGatewayServersRpc = Rpc.make(WS_METHODS.mcpGatewayServers, {
  payload: Schema.Struct({}),
  success: McpGatewayServers,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsMcpServerIconsRpc = Rpc.make(WS_METHODS.mcpServerIcons, {
  payload: Schema.Struct({}),
  success: McpServerIcons,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsMcpGatewaySignInStartRpc = Rpc.make(WS_METHODS.mcpGatewaySignInStart, {
  payload: McpGatewayServerInput,
  success: McpGatewaySignInStartResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsMcpGatewaySignInCompleteRpc = Rpc.make(WS_METHODS.mcpGatewaySignInComplete, {
  payload: McpGatewaySignInCompleteInput,
  success: ProviderMcpSignInCompleteResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsMcpGatewaySignOutRpc = Rpc.make(WS_METHODS.mcpGatewaySignOut, {
  payload: McpGatewayServerInput,
  success: Schema.Void,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsSubscribeVcsBranchRpc = Rpc.make(WS_METHODS.subscribeVcsBranch, {
  payload: VcsStatusInput,
  success: VcsBranchStatus,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsVcsRefreshBranchRpc = Rpc.make(WS_METHODS.vcsRefreshBranch, {
  payload: VcsStatusInput,
  success: Schema.Void,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsSubscribeVcsStatusRpc = Rpc.make(WS_METHODS.subscribeVcsStatus, {
  payload: VcsStatusSubscriptionInput,
  success: VcsStatusStreamEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsVcsPullRpc = Rpc.make(WS_METHODS.vcsPull, {
  payload: VcsPullInput,
  success: VcsPullResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRefreshStatusRpc = Rpc.make(WS_METHODS.vcsRefreshStatus, {
  payload: Schema.Struct({
    ...VcsStatusInput.fields,
    localOnly: Schema.optional(Schema.Boolean),
    /** Omit the full status body when updates already arrive over `subscribeVcsStatus`. */
    omitResult: Schema.optional(Schema.Boolean),
  }),
  success: VcsRefreshStatusResponse,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsSubscribeWorktreeSetupRpc = Rpc.make(WS_METHODS.subscribeWorktreeSetup, {
  payload: WorktreeSetupSubscribeInput,
  success: WorktreeSetupStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorktreeSetupCancelRpc = Rpc.make(WS_METHODS.worktreeSetupCancel, {
  payload: WorktreeSetupCancelInput,
  success: WorktreeSetupCancelResult,
  error: EnvironmentAuthorizationError,
});

const WsGitRunStackedActionRpc = Rpc.make(WS_METHODS.gitRunStackedAction, {
  payload: GitRunStackedActionInput,
  success: GitActionProgressEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsGitResolvePullRequestRpc = Rpc.make(WS_METHODS.gitResolvePullRequest, {
  payload: GitPullRequestRefInput,
  success: GitResolvePullRequestResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsGitPreparePullRequestThreadRpc = Rpc.make(WS_METHODS.gitPreparePullRequestThread, {
  payload: GitPreparePullRequestThreadInput,
  success: GitPreparePullRequestThreadResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsVcsListRefsRpc = Rpc.make(WS_METHODS.vcsListRefs, {
  payload: VcsListRefsInput,
  success: VcsListRefsResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsCreateWorktreeRpc = Rpc.make(WS_METHODS.vcsCreateWorktree, {
  // Worktrees use the managed folder; required null path preserves compatibility with older servers.
  payload: Schema.Struct({ ...VcsCreateWorktreeInput.fields, path: Schema.Null }),
  success: VcsCreateWorktreeResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRemoveWorktreeRpc = Rpc.make(WS_METHODS.vcsRemoveWorktree, {
  payload: VcsRemoveWorktreeInput,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsCreateRefRpc = Rpc.make(WS_METHODS.vcsCreateRef, {
  payload: VcsCreateRefInput,
  success: VcsCreateRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsSwitchRefRpc = Rpc.make(WS_METHODS.vcsSwitchRef, {
  payload: VcsSwitchRefInput,
  success: VcsSwitchRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsInitRpc = Rpc.make(WS_METHODS.vcsInit, {
  payload: VcsInitInput,
  error: Schema.Union([VcsError, EnvironmentAuthorizationError]),
});

const WsReviewGetBranchCommitsRpc = Rpc.make(WS_METHODS.reviewGetBranchCommits, {
  payload: ReviewBranchCommitsInput,
  success: ReviewBranchCommitsResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsReviewGetDiffPreviewRpc = Rpc.make(WS_METHODS.reviewGetDiffPreview, {
  payload: ReviewDiffPreviewInput,
  success: ReviewDiffPreviewResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsReviewGetDiffFileContentsRpc = Rpc.make(WS_METHODS.reviewGetDiffFileContents, {
  payload: ReviewDiffFileContentsInput,
  success: ReviewDiffFileContentsResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsTerminalOpenRpc = Rpc.make(WS_METHODS.terminalOpen, {
  payload: TerminalOpenInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalAttachRpc = Rpc.make(WS_METHODS.terminalAttach, {
  payload: TerminalAttachInput,
  success: TerminalAttachStreamEvent,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTerminalObserveRpc = Rpc.make(WS_METHODS.terminalObserve, {
  payload: TerminalObserveInput,
  success: TerminalAttachStreamEvent,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTerminalWriteRpc = Rpc.make(WS_METHODS.terminalWrite, {
  payload: TerminalWriteInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalResizeRpc = Rpc.make(WS_METHODS.terminalResize, {
  payload: TerminalResizeInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalClearRpc = Rpc.make(WS_METHODS.terminalClear, {
  payload: TerminalClearInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalCloseRpc = Rpc.make(WS_METHODS.terminalClose, {
  payload: TerminalCloseInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsPreviewOpenRpc = Rpc.make(WS_METHODS.previewOpen, {
  payload: PreviewOpenInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewResizeRpc = Rpc.make(WS_METHODS.previewResize, {
  payload: PreviewResizeInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewAdjustRpc = Rpc.make(WS_METHODS.previewAdjust, {
  payload: PreviewAdjustInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewCloseRpc = Rpc.make(WS_METHODS.previewClose, {
  payload: PreviewCloseInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewListRpc = Rpc.make(WS_METHODS.previewList, {
  payload: PreviewListInput,
  success: PreviewListResult,
  error: EnvironmentAuthorizationError,
});

const WsPreviewClearProfileRpc = Rpc.make(WS_METHODS.previewClearProfile, {
  payload: PreviewClearProfileInput,
  error: Schema.Union([PreviewClearProfileError, EnvironmentAuthorizationError]),
});

const WsPreviewReportProfilesRpc = Rpc.make(WS_METHODS.previewReportProfiles, {
  payload: PreviewReportProfilesInput,
  error: EnvironmentAuthorizationError,
});

const WsPreviewReportStatusRpc = Rpc.make(WS_METHODS.previewReportStatus, {
  payload: PreviewReportStatusInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsSubscribePreviewEventsRpc = Rpc.make(WS_METHODS.subscribePreviewEvents, {
  payload: Schema.Struct({}),
  success: PreviewEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeHtmlPreviewThemeRpc = Rpc.make(WS_METHODS.subscribeHtmlPreviewTheme, {
  payload: Schema.Struct({ threadId: ThreadId, theme: HtmlPreviewTheme }),
  success: Schema.Literal(true),
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsCanvasSubscribeAgentRequestsRpc = Rpc.make(WS_METHODS.canvasSubscribeAgentRequests, {
  payload: CanvasSubscribeAgentRequestsInput,
  success: CanvasAgentRequest,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsCanvasReportRpc = Rpc.make(WS_METHODS.canvasReport, {
  payload: CanvasReportInput,
  error: EnvironmentAuthorizationError,
});

const WsPreviewStopLocalServerRpc = Rpc.make(WS_METHODS.previewStopLocalServer, {
  payload: PreviewStopLocalServerInput,
  error: Schema.Union([PreviewStopLocalServerError, EnvironmentAuthorizationError]),
});

const WsSubscribeDiscoveredLocalServersRpc = Rpc.make(WS_METHODS.subscribeDiscoveredLocalServers, {
  payload: Schema.Struct({
    configuredUrls: Schema.optional(ConfiguredLocalServerUrls),
  }),
  success: DiscoveredLocalServerList,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsComputerUseStatusRpc = Rpc.make(WS_METHODS.computerUseStatus, {
  payload: Schema.Struct({}),
  success: ComputerUseStatus,
  error: EnvironmentAuthorizationError,
});

const WsComputerUseOpenPermissionsRpc = Rpc.make(WS_METHODS.computerUseOpenPermissions, {
  payload: ComputerUseOpenPermissionsInput,
  success: ComputerUseOpenPermissionsResult,
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
});

const WsComputerUseResetPermissionsRpc = Rpc.make(WS_METHODS.computerUseResetPermissions, {
  payload: Schema.Struct({}),
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
});

const WsDeviceTestHostRpc = Rpc.make(WS_METHODS.deviceTestHost, {
  payload: SshDeviceHostConfig,
  success: DeviceHostSummary,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceEasAccountRpc = Rpc.make(WS_METHODS.deviceEasAccount, {
  payload: DeviceEasAccountInput,
  success: DeviceEasAccount,
  error: Schema.Union([DeviceEasAccountError, EnvironmentAuthorizationError]),
});

const WsDeviceSimlockIdentityRpc = Rpc.make(WS_METHODS.deviceSimlockIdentity, {
  payload: DeviceSimlockIdentityInput,
  success: DeviceSimlockIdentity,
  error: Schema.Union([DeviceSimlockIdentityError, EnvironmentAuthorizationError]),
});

const WsDeviceListRpc = Rpc.make(WS_METHODS.deviceList, {
  payload: DeviceListInput,
  success: DeviceServiceState,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceConfigureRpc = Rpc.make(WS_METHODS.deviceConfigure, {
  payload: DeviceConfigureInput,
  success: DeviceServiceState,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceOpenRpc = Rpc.make(WS_METHODS.deviceOpen, {
  payload: DeviceOpenInput,
  success: DeviceSession,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceCloseRpc = Rpc.make(WS_METHODS.deviceClose, {
  payload: DeviceCloseInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceShutdownRpc = Rpc.make(WS_METHODS.deviceShutdown, {
  payload: DeviceShutdownInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceDetailRpc = Rpc.make(WS_METHODS.deviceDetail, {
  payload: DeviceDetailInput,
  success: DeviceDetail,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceActionRpc = Rpc.make(WS_METHODS.deviceAction, {
  payload: DeviceActionInput,
  success: DeviceDetail,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsSubscribeDeviceStateRpc = Rpc.make(WS_METHODS.subscribeDeviceState, {
  payload: Schema.Struct({}),
  success: DeviceServiceState,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsOrchestrationV2DispatchCommandRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
  payload: OrchestrationV2RpcSchemas.dispatchCommand.input,
  success: OrchestrationV2RpcSchemas.dispatchCommand.output,
  error: Schema.Union([OrchestrationV2DispatchCommandError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetTurnDiffRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnDiff, {
  payload: OrchestrationV2RpcSchemas.getTurnDiff.input,
  success: OrchestrationV2RpcSchemas.getTurnDiff.output,
  error: Schema.Union([OrchestrationGetTurnDiffError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetFullThreadDiffRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  {
    payload: OrchestrationV2RpcSchemas.getFullThreadDiff.input,
    success: OrchestrationV2RpcSchemas.getFullThreadDiff.output,
    error: Schema.Union([OrchestrationGetFullThreadDiffError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2SearchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThread, {
  payload: OrchestrationV2SearchThreadInput,
  success: OrchestrationV2SearchThreadResult,
  error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2SearchThreadStreamRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  {
    payload: OrchestrationV2SearchThreadInput,
    success: OrchestrationV2SearchThreadResult,
    error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SearchThreadsRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreads, {
  payload: OrchestrationV2SearchThreadsInput,
  success: OrchestrationV2SearchThreadsResult,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadFamilyRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
  payload: OrchestrationV2RpcSchemas.getThreadFamily.input,
  success: OrchestrationV2RpcSchemas.getThreadFamily.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadTitlesRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, {
  payload: OrchestrationV2RpcSchemas.getThreadTitles.input,
  success: OrchestrationV2RpcSchemas.getThreadTitles.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadLinkMetadataRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
  {
    payload: OrchestrationV2RpcSchemas.getThreadLinkMetadata.input,
    success: OrchestrationV2RpcSchemas.getThreadLinkMetadata.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetWorktreeThreadIdsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
  {
    payload: OrchestrationV2RpcSchemas.getWorktreeThreadIds.input,
    success: OrchestrationV2RpcSchemas.getWorktreeThreadIds.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetOlderSettledThreadsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  {
    payload: OrchestrationV2RpcSchemas.getOlderSettledThreads.input,
    success: OrchestrationV2RpcSchemas.getOlderSettledThreads.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadProjectionRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  {
    payload: OrchestrationV2RpcSchemas.getThreadProjection.input,
    success: OrchestrationV2RpcSchemas.getThreadProjection.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2StopWorkflowRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.stopWorkflow, {
  payload: OrchestrationV2RpcSchemas.stopWorkflow.input,
  success: OrchestrationV2RpcSchemas.stopWorkflow.output,
  error: Schema.Union([OrchestrationV2StopWorkflowError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2ForceStopThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.forceStopThread, {
  payload: OrchestrationV2RpcSchemas.forceStopThread.input,
  success: OrchestrationV2RpcSchemas.forceStopThread.output,
  error: Schema.Union([OrchestrationV2ForceStopThreadError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetWorkflowScriptRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
  {
    payload: OrchestrationV2RpcSchemas.getWorkflowScript.input,
    success: OrchestrationV2RpcSchemas.getWorkflowScript.output,
    error: Schema.Union([OrchestrationGetWorkflowScriptError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetNativeChildWorkRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
  {
    payload: OrchestrationV2RpcSchemas.getNativeChildWork.input,
    success: OrchestrationV2RpcSchemas.getNativeChildWork.output,
    error: Schema.Union([OrchestrationV2GetNativeChildWorkError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetTurnItemRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
  payload: OrchestrationV2RpcSchemas.getTurnItem.input,
  success: OrchestrationV2RpcSchemas.getTurnItem.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadContextRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadContext,
  {
    payload: OrchestrationV2RpcSchemas.getThreadContext.input,
    success: OrchestrationV2RpcSchemas.getThreadContext.output,
    error: Schema.Union([OrchestrationV2ThreadContextError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2ControlThreadContextRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.controlThreadContext,
  {
    payload: OrchestrationV2RpcSchemas.controlThreadContext.input,
    success: OrchestrationV2RpcSchemas.controlThreadContext.output,
    error: Schema.Union([OrchestrationV2ThreadContextError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2LaunchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.launchThread, {
  payload: OrchestrationV2RpcSchemas.launchThread.input,
  success: OrchestrationV2RpcSchemas.launchThread.output,
  error: Schema.Union([OrchestrationV2ThreadLaunchError, EnvironmentAuthorizationError]),
});

export const WsOrchestrationV2SubscribeShellRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  {
    payload: OrchestrationV2RpcSchemas.subscribeShell.input,
    success: OrchestrationV2RpcSchemas.subscribeShell.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SubscribeThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
  payload: OrchestrationV2RpcSchemas.subscribeThread.input,
  success: OrchestrationV2RpcSchemas.subscribeThread.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SubscribeCommandOutputRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  {
    payload: OrchestrationV2RpcSchemas.subscribeCommandOutput.input,
    success: OrchestrationV2RpcSchemas.subscribeCommandOutput.output,
    error: Schema.Union([OrchestrationV2CommandOutputError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SubscribePromptSuggestionRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
  {
    payload: OrchestrationV2RpcSchemas.subscribePromptSuggestion.input,
    success: OrchestrationV2RpcSchemas.subscribePromptSuggestion.output,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

const WsSubscribeTerminalMetadataRpc = Rpc.make(WS_METHODS.subscribeTerminalMetadata, {
  payload: Schema.Struct({}),
  success: TerminalMetadataStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({
    /** Skip keybinding rules and updates for clients without a keybinding UI. */
    omitKeybindings: Schema.optional(Schema.Boolean),
    /** Send only keybinding rules that differ from defaults when `keybindingsDefaultsDigest` matches. */
    keybindingsOverridesOnly: Schema.optional(Schema.Boolean),
    /** Compiled digest of client default keybindings; mismatches fall back to full keybindings. */
    keybindingsDefaultsDigest: Schema.optional(TrimmedNonEmptyString),
    /** Strip default `ServerSettings` fields (`compactSnapshot` / `settingsPatched`) when `settingsDefaultsDigest` matches. */
    sparseSettings: Schema.optional(Schema.Boolean),
    /** Compiled digest of client default `ServerSettings`; mismatches fall back to full settings. */
    settingsDefaultsDigest: Schema.optional(TrimmedNonEmptyString),
    /** Opt-in protects older clients that reject unknown theme event types. */
    environmentThemes: Schema.optional(Schema.Boolean),
    usageLimitSources: Schema.optional(Schema.Boolean),
    hostPressure: Schema.optional(Schema.Boolean),
    /** Advertise client handling before the server offers /usage-limits, or older clients send it as a prompt. */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** Omit per-cwd provider snapshots; the client fetches its cwd through `server.refreshProviders`. */
    workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
    /** With on-demand snapshots, also omit machine slash commands and skills a cwd snapshot replaces. */
    providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
    /**
     * With on-demand catalogs, send a `catalogDigest` in place of the machine slash command names
     * and skills. The client keeps the lists it holds and loads new ones with a cwd snapshot.
     */
    providerCatalogDigests: Schema.optional(Schema.Boolean),
    /** Send provider changes as `providerStatusDeltas`; older clients reject the event type. */
    providerStatusDeltas: Schema.optional(Schema.Boolean),
    /**
     * Send model option descriptors that repeat once, in `modelCapabilityProfiles`, with the models
     * pointing at them by `optionProfileId`. A snapshot that uses it arrives as `compactSnapshot`.
     */
    modelCapabilityProfiles: Schema.optional(Schema.Boolean),
    /** Send late open/endpoint discovery as `discoveryUpdated`; older clients reject the event type. */
    discoveryDeltas: Schema.optional(Schema.Boolean),
    /** Send checkedAt-only provider and usage-limit polls as `checkStampsUpdated`; older clients reject the event type. */
    checkStampDeltas: Schema.optional(Schema.Boolean),
  }),
  success: ServerConfigStreamEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

/**
 * What `workflows.start` runs: a registered workflow, the payload it decodes, and the key that
 * makes a retry the same run. Callers own the key, so a lost reply cannot start the work twice.
 */
const WorkflowStartInput = Schema.Struct({
  workflow: Schema.String,
  payload: Schema.Json,
  idempotencyKey: Schema.String,
});
const WorkflowStartResult = Schema.Struct({ runId: Schema.String });

const WsWorkflowsStartRpc = Rpc.make(WS_METHODS.workflowsStart, {
  payload: WorkflowStartInput,
  success: WorkflowStartResult,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsSubscribeRpc = Rpc.make(WS_METHODS.workflowsSubscribe, {
  payload: WorkflowRunsSubscribeInput,
  success: WorkflowRunsUpdate,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorkflowsCountsRpc = Rpc.make(WS_METHODS.workflowsCounts, {
  payload: WorkflowRunsSubscribeInput,
  success: WorkflowCounts,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorkflowsGetRpc = Rpc.make(WS_METHODS.workflowsGet, {
  payload: WorkflowRunGetInput,
  success: WorkflowRunDetail,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsAboutRpc = Rpc.make(WS_METHODS.workflowsAbout, {
  payload: WorkflowRunsAboutInput,
  success: WorkflowRunsAbout,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsAnswerRpc = Rpc.make(WS_METHODS.workflowsAnswer, {
  payload: WorkflowAnswerInput,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsResumeRpc = Rpc.make(WS_METHODS.workflowsResume, {
  payload: WorkflowRunResumeInput,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsCancelRpc = Rpc.make(WS_METHODS.workflowsCancel, {
  payload: WorkflowRunCancelInput,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsGetDefinitionRpc = Rpc.make(WS_METHODS.workflowsGetDefinition, {
  payload: WorkflowDefinitionGetInput,
  success: WorkflowDefinitionFiles,
  error: EnvironmentAuthorizationError,
});

const WsWorkflowsSaveDefinitionRpc = Rpc.make(WS_METHODS.workflowsSaveDefinition, {
  payload: WorkflowDefinitionSaveInput,
  success: WorkflowDefinitionChangeResult,
  error: EnvironmentAuthorizationError,
});

const WsWorkflowsDeleteDefinitionRpc = Rpc.make(WS_METHODS.workflowsDeleteDefinition, {
  payload: WorkflowDefinitionDeleteInput,
  success: WorkflowDefinitionChangeResult,
  error: EnvironmentAuthorizationError,
});

const WsDynamicWorkflowStartRpc = Rpc.make(WS_METHODS.dynamicWorkflowStart, {
  payload: DynamicWorkflowStartInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowApproveRpc = Rpc.make(WS_METHODS.dynamicWorkflowApprove, {
  payload: DynamicWorkflowApproveInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowDenyRpc = Rpc.make(WS_METHODS.dynamicWorkflowDeny, {
  payload: DynamicWorkflowDenyInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowStopRpc = Rpc.make(WS_METHODS.dynamicWorkflowStop, {
  payload: DynamicWorkflowStopInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowResumeRpc = Rpc.make(WS_METHODS.dynamicWorkflowResume, {
  payload: DynamicWorkflowResumeInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowPauseRpc = Rpc.make(WS_METHODS.dynamicWorkflowPause, {
  payload: DynamicWorkflowStopInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowResumePausedRpc = Rpc.make(WS_METHODS.dynamicWorkflowResumePaused, {
  payload: DynamicWorkflowStopInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowStopAgentRpc = Rpc.make(WS_METHODS.dynamicWorkflowStopAgent, {
  payload: DynamicWorkflowAgentControlInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowRestartAgentRpc = Rpc.make(WS_METHODS.dynamicWorkflowRestartAgent, {
  payload: DynamicWorkflowAgentControlInput,
  success: DynamicWorkflowStartResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowGetRpc = Rpc.make(WS_METHODS.dynamicWorkflowGet, {
  payload: DynamicWorkflowGetInput,
  success: DynamicWorkflowRunDetail,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowListRpc = Rpc.make(WS_METHODS.dynamicWorkflowList, {
  payload: DynamicWorkflowListInput,
  success: DynamicWorkflowListResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowSavedListRpc = Rpc.make(WS_METHODS.dynamicWorkflowSavedList, {
  payload: DynamicWorkflowSavedListInput,
  success: DynamicWorkflowSavedListResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsDynamicWorkflowSaveRpc = Rpc.make(WS_METHODS.dynamicWorkflowSave, {
  payload: DynamicWorkflowSaveInput,
  success: DynamicWorkflowSaveResult,
  error: Schema.Union([DynamicWorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksSubscribeRpc = Rpc.make(WS_METHODS.scheduledTasksSubscribe, {
  payload: ScheduledTaskListInput,
  success: ScheduledTaskListResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsScheduledTasksUpsertRpc = Rpc.make(WS_METHODS.scheduledTasksUpsert, {
  payload: ScheduledTaskUpsertInput,
  success: ScheduledTaskMutationResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksSetEnabledRpc = Rpc.make(WS_METHODS.scheduledTasksSetEnabled, {
  payload: ScheduledTaskSetEnabledInput,
  success: ScheduledTaskMutationResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksDeleteRpc = Rpc.make(WS_METHODS.scheduledTasksDelete, {
  payload: ScheduledTaskDeleteInput,
  success: ScheduledTaskDeleteResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksRunNowRpc = Rpc.make(WS_METHODS.scheduledTasksRunNow, {
  payload: ScheduledTaskRunNowInput,
  success: ScheduledTaskRunNowResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksRotateWebhookTokenRpc = Rpc.make(
  WS_METHODS.scheduledTasksRotateWebhookToken,
  {
    payload: ScheduledTaskRotateWebhookTokenInput,
    success: ScheduledTaskMutationResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsGuestShareCreateRpc = Rpc.make(WS_METHODS.guestShareCreate, {
  payload: GuestShareCreateInput,
  success: GuestShareCreateResult,
  error: Schema.Union([GuestShareCreateError, EnvironmentAuthorizationError]),
});

const WsSecretsAnswerRequestRpc = Rpc.make(WS_METHODS.secretsAnswerRequest, {
  payload: SecretRequestAnswerInput,
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});

const WsAgentFeedbackAnswerRequestRpc = Rpc.make(WS_METHODS.agentFeedbackAnswerRequest, {
  payload: AgentFeedbackAnswerInput,
  error: Schema.Union([AgentFeedbackRequestError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksListWebhookDeliveriesRpc = Rpc.make(
  WS_METHODS.scheduledTasksListWebhookDeliveries,
  {
    payload: ScheduledTaskListWebhookDeliveriesInput,
    success: ScheduledTaskListWebhookDeliveriesResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsScheduledTasksGetWebhookDeliveryRpc = Rpc.make(
  WS_METHODS.scheduledTasksGetWebhookDelivery,
  {
    payload: ScheduledTaskGetWebhookDeliveryInput,
    success: ScheduledTaskGetWebhookDeliveryResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const triggerAddressError = Schema.Union([AuthTriggerAddressError, EnvironmentAuthorizationError]);
const WsAuthTriggerAddressesOnRevokeRpc = Rpc.make(WS_METHODS.authTriggerAddressesOnRevoke, {
  payload: AuthTriggerAddressesOnRevokeInput,
  success: AuthTriggerAddressesOnRevokeResult,
  error: triggerAddressError,
});

const WsAuthChangedTriggerAddressesRpc = Rpc.make(WS_METHODS.authChangedTriggerAddresses, {
  payload: Schema.Struct({}),
  success: AuthChangedTriggerAddressesResult,
  error: triggerAddressError,
});

const WsAuthDismissTriggerAddressRpc = Rpc.make(WS_METHODS.authDismissTriggerAddress, {
  payload: AuthDismissTriggerAddressInput,
  success: AuthChangedTriggerAddressesResult,
  error: triggerAddressError,
});

const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  error: Schema.Union([AuthAccessStreamError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeResourceTelemetryRpc = Rpc.make(WS_METHODS.subscribeResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetrySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export class RpcScopeAuthorization extends RpcMiddleware.Service<RpcScopeAuthorization>()(
  "n9/contracts/RpcScopeAuthorization",
  { error: EnvironmentAuthorizationError },
) {}

const WsRpcGroupRaw = RpcGroup.make(
  WsIssuesListRpc,
  WsIssuesDetailRpc,
  WsIssuesCommentsRpc,
  WsIssuesTemplatesRpc,
  WsIssuesCandidatesRpc,
  WsIssuesLinkedThreadsRpc,
  WsIssuesCreateRpc,
  WsIssuesCommentRpc,
  WsIssuesUpdateRpc,
  WsIssuesSetStateRpc,
  WsIssuesReactRpc,
  WsBotTemplatesListRpc,
  WsBotTemplatesGetRpc,
  WsBotTemplatesGetVersionRpc,
  WsBotTemplatesListVersionsRpc,
  WsBotTemplatesCreateRpc,
  WsBotTemplatesUpdateRpc,
  WsBotTemplatesCloneRpc,
  WsBotTemplatesRemoveRpc,
  WsBotTemplatesRestoreRpc,
  WsBotTemplatesImportDirectoryRpc,
  WsBotTemplatesExportDirectoryRpc,
  WsBotsListRpc,
  WsBotsGetRpc,
  WsBotsCreateRpc,
  WsBotsUpdateRpc,
  WsBotsRemoveRpc,
  WsBotsRestoreRpc,
  WsBotsPreviewUpgradeRpc,
  WsBotsUpgradeRpc,
  WsBotsListNotesRpc,
  WsBotsAddNoteRpc,
  WsBotsUpdateNoteRpc,
  WsBotsRemoveNoteRpc,
  WsBotsSendMessageRpc,
  WsBotsRotateSessionRpc,
  WsRoomsAddBotMemberRpc,
  WsDispatchBindRpc,
  WsDispatchLaunchRpc,
  WsDispatchFollowUpRpc,
  WsDispatchShowRpc,
  WsDispatchCancelRpc,
  WsDispatchAnswerRpc,
  WsDispatchAcceptRpc,
  WsDispatchMergeRpc,
  WsDispatchCloseRpc,
  WsDispatchStopRpc,
  WsDispatchInputsRpc,
  WsDispatchInputAdminRpc,
  WsDispatchReceiptsRpc,
  WsDispatchWaitRpc,
  WsDispatchSignalRpc,
  WsRoomsListBotsRpc,
  WsRoomsCreateBotRpc,
  WsRoomsUpdateBotRpc,
  WsRoomsListRpc,
  WsRoomsGetRpc,
  WsRoomsCreateRpc,
  WsRoomsAddMemberRpc,
  WsRoomsRemoveMemberRpc,
  WsRoomsBindProjectRpc,
  WsRoomsAddFolderRpc,
  WsRoomsRemoveFolderRpc,
  WsRoomsSummonRpc,
  WsRoomsPostMessageRpc,
  WsRoomsStopRpc,
  WsRoomsResumeRpc,
  WsRoomsArchiveRpc,
  WsRoomsUnarchiveRpc,
  WsRoomsDeleteRpc,
  WsRoomsAcceptPendingRpc,
  WsRoomsTimelineRpc,
  WsRoomsTasksListRpc,
  WsRoomsTasksCreateRpc,
  WsRoomsTasksUpdateRpc,
  WsRoomsTasksClaimRpc,
  WsRoomsDecisionsListRpc,
  WsRoomsDecisionsCreateRpc,
  WsRoomsDecisionsAnswerRpc,
  WsRoomsContextRpc,
  WsRoomsRebuildSummaryRpc,
  WsRoomsRotateMemberSessionRpc,
  WsRoomsBotNotesRpc,
  WsRoomsAddPinRpc,
  WsRoomsRemovePinRpc,
  WsRoomsAddBotNoteRpc,
  WsRoomsUpdateBotNoteRpc,
  WsRoomsRemoveBotNoteRpc,
  WsRoomsUpdateMemberHeartbeatRpc,
  WsRoomsRunHeartbeatNowRpc,
  WsRoomsWakeMemberRpc,
  WsRoomsInstantiateMemberRpc,
  WsRoomsUpdateMemberInstanceRpc,
  WsRoomsPreviewMemberUpgradeRpc,
  WsRoomsUpgradeMemberInstanceRpc,
  WsRoomsRemoveMemberInstanceRpc,
  WsRoomsSetFolderAccessRpc,
  WsRoomsUpdateOrchestrationRpc,
  WsRoomsListMemberNotesRpc,
  WsRoomsAddMemberNoteRpc,
  WsRoomsUpdateMemberNoteRpc,
  WsRoomsRemoveMemberNoteRpc,
  WsIssueTrackersListRpc,
  WsIssueTrackersConnectRpc,
  WsIssueTrackersBindProjectRpc,
  WsDynamicWorkflowStartRpc,
  WsDynamicWorkflowApproveRpc,
  WsDynamicWorkflowDenyRpc,
  WsDynamicWorkflowStopRpc,
  WsDynamicWorkflowPauseRpc,
  WsDynamicWorkflowResumePausedRpc,
  WsDynamicWorkflowStopAgentRpc,
  WsDynamicWorkflowRestartAgentRpc,
  WsDynamicWorkflowResumeRpc,
  WsDynamicWorkflowGetRpc,
  WsDynamicWorkflowListRpc,
  WsDynamicWorkflowSavedListRpc,
  WsDynamicWorkflowSaveRpc,
  WsGuestShareCreateRpc,
  WsServerProbeRpc,
  WsServerGetConfigRpc,
  WsServerRefreshProvidersRpc,
  WsToolsListRpc,
  WsToolsAgentMcpServersRpc,
  WsServerUpdateProviderRpc,
  WsProviderConsumeResetCreditRpc,
  WsProviderAuthStartRpc,
  WsProviderAuthCompleteRpc,
  WsChatGptReconnectProfileRpc,
  WsChatGptImportProfileRpc,
  WsChatGptHandoffSubscribeRpc,
  WsProviderAuthRespondRpc,
  WsProviderAuthCancelRpc,
  WsProviderAuthRemoveMethodRpc,
  WsProviderAuthLogoutRpc,
  WsProviderAuthSubscribeRpc,
  WsProviderInstallStartRpc,
  WsProviderInstallCancelRpc,
  WsProviderInstallSubscribeRpc,
  WsProviderInstallRemoveRpc,
  WsServerUpdateServerRpc,
  WsServerGetNpmReleaseRpc,
  WsServerUpdateServerWithProgressRpc,
  WsServerCommitDesktopUpdateRpc,
  WsServerUpsertKeybindingRpc,
  WsServerRemoveKeybindingRpc,
  WsServerRunStorageCleanupRpc,
  WsServerGetStorageCleanupReportRpc,
  WsServerGetDatabaseStorageRpc,
  WsServerGetSettingsRpc,
  WsServerReclaimDatabaseSpaceRpc,
  WsServerUpdateSettingsRpc,
  WsPeerLinksListRpc,
  WsPeerLinksNamesRpc,
  WsThreadHandoffOptionsRpc,
  WsThreadHandoffStartRpc,
  WsThreadHandoffCancelRpc,
  WsThreadHandoffAdoptRpc,
  WsPeerLinksLinkRpc,
  WsPeerLinksUnlinkRpc,
  WsPeerLinksAnswerRequestRpc,
  WsPeerLinksSubscribeThreadRpc,
  WsPeerLinksThreadHistoryPageRpc,
  WsPeerLinksThreadItemRpc,
  WsPeerLinksPairClientRpc,
  WsPeerLinksPairLinkRpc,
  WsServerDiscoverSourceControlRpc,
  WsServerCheckSecretSourceRpc,
  WsServerSearchAcpRegistryRpc,
  WsServerDetectLocalAgentsRpc,
  WsServerPrepareAcpRegistryAgentRpc,
  WsServerUninstallAcpRegistryManagedBinaryRpc,
  WsServerAcceptAcpRegistryUrlAuthRpc,
  WsServerListAcpRegistrySessionsRpc,
  WsServerImportAcpRegistrySessionRpc,
  WsServerDeleteAcpRegistrySessionRpc,
  WsServerListAcpRegistryProvidersRpc,
  WsServerGetProviderRuntimeModeLimitsRpc,
  WsProviderDiscoverModelsRpc,
  WsServerSetAcpRegistryProviderRpc,
  WsServerDisableAcpRegistryProviderRpc,
  WsServerLogoutAcpRegistryRpc,
  WsServerNoexpLoginRpc,
  WsServerNoexpKeyLoginRpc,
  WsServerNoexpSetCustomModelsRpc,
  WsServerNoexpLogoutRpc,
  WsServerNoexpStatusRpc,
  WsServerGatewayLoginRpc,
  WsServerGatewayKeyLoginRpc,
  WsServerGatewaySetCustomModelsRpc,
  WsServerGatewayLogoutRpc,
  WsServerGatewayStatusRpc,
  WsServerGatewayDeviceStartRpc,
  WsServerGatewayDevicePollRpc,
  WsServerGatewayRegisterOptionsRpc,
  WsServerGatewaySendVerifyCodeRpc,
  WsServerGatewayRegisterRpc,
  WsServerGetGlobalInstructionsRpc,
  WsServerWriteGlobalInstructionsRpc,
  WsServerGetTraceDiagnosticsRpc,
  WsServerGetProcessDiagnosticsRpc,
  WsServerGetHostResourcesRpc,
  WsServerGetProcessResourceHistoryRpc,
  WsServerGetResourceTelemetryHistoryRpc,
  WsServerRetryResourceTelemetryRpc,
  WsServerListTextGeneratorModelsRpc,
  WsServerPrepareTriageRpc,
  WsServerGetUsageSummaryRpc,
  WsServerRefreshUsageRatesRpc,
  WsServerSignalProcessRpc,
  WsWorkflowsStartRpc,
  WsWorkflowsSubscribeRpc,
  WsWorkflowsCountsRpc,
  WsWorkflowsGetRpc,
  WsWorkflowsAboutRpc,
  WsWorkflowsAnswerRpc,
  WsWorkflowsResumeRpc,
  WsWorkflowsCancelRpc,
  WsWorkflowsGetDefinitionRpc,
  WsWorkflowsSaveDefinitionRpc,
  WsWorkflowsDeleteDefinitionRpc,
  WsScheduledTasksSubscribeRpc,
  WsScheduledTasksUpsertRpc,
  WsScheduledTasksSetEnabledRpc,
  WsScheduledTasksDeleteRpc,
  WsScheduledTasksRunNowRpc,
  WsScheduledTasksRotateWebhookTokenRpc,
  WsSecretsAnswerRequestRpc,
  WsAgentFeedbackAnswerRequestRpc,
  WsScheduledTasksListWebhookDeliveriesRpc,
  WsScheduledTasksGetWebhookDeliveryRpc,
  WsServerReportClientActivityRpc,
  WsCloudGetRelayClientStatusRpc,
  WsCloudInstallRelayClientRpc,
  WsPullRequestsListRpc,
  WsPullRequestsListStatsRpc,
  WsPullRequestsFilterOptionsRpc,
  WsPullRequestsSummaryRpc,
  WsPullRequestsRoutingRpc,
  WsPullRequestsRoutingIdentityRpc,
  WsPullRequestsStackRpc,
  WsPullRequestsLinkedThreadsRpc,
  WsPullRequestsDetailRpc,
  WsPullRequestsPreviewRpc,
  WsPullRequestsChecksRpc,
  WsPullRequestsActivityRpc,
  WsPullRequestsReviewGuideRpc,
  WsPullRequestsGenerateReviewGuideRpc,
  WsPullRequestsThreadCommentsRpc,
  WsPullRequestsDiffFileContentsRpc,
  WsPullRequestsFilesViewedRpc,
  WsPullRequestsChangeBreakdownRpc,
  WsPullRequestsSetFilesViewedRpc,
  WsPullRequestsRunActionRpc,
  WsPullRequestsUpdateRpc,
  WsPullRequestsCommentRpc,
  WsPullRequestsUpdateCommentRpc,
  WsPullRequestsSubmitReviewRpc,
  WsPullRequestsReplyToThreadRpc,
  WsPullRequestsSetThreadResolutionRpc,
  WsPullRequestsSetReactionRpc,
  WsPullRequestsInvalidateRpc,
  WsPullRequestsReportStateRpc,
  WsPullRequestsSubscribeRefreshesRpc,
  WsPullRequestsSubscribeLinkedThreadRefreshesRpc,
  WsPullRequestsReviewerCandidatesRpc,
  WsPullRequestsRequestReviewersRpc,
  WsPullRequestsLabelCandidatesRpc,
  WsPullRequestsSetLabelsRpc,
  WsSourceControlLookupRepositoryRpc,
  WsSourceControlCloneRepositoryRpc,
  WsSourceControlPublishRepositoryRpc,
  WsSourceControlSignInStartRpc,
  WsSourceControlSignInWaitRpc,
  WsSourceControlSignInCancelRpc,
  WsSourceControlAppAccessRpc,
  WsSourceControlStarredRpc,
  WsSourceControlStarRpc,
  WsProjectCloneStartRpc,
  WsProjectCloneCancelRpc,
  WsProjectCloneRetryRpc,
  WsSubscribeProjectClonesRpc,
  WsProjectsListEntriesRpc,
  WsProjectsListIgnoredFilesRpc,
  WsProjectsReadFileRpc,
  WsProjectsSearchContentsRpc,
  WsProjectsSearchEntriesRpc,
  WsProjectsEnsureScratchRpc,
  WsProjectsCreateNewRpc,
  WsProjectsCreateFromThreadRpc,
  WsThreadsMoveWorkspaceRpc,
  WsProjectsWriteFileRpc,
  WsProjectsMutateRpc,
  WsShellOpenInEditorRpc,
  WsFilesystemBrowseRpc,
  WsWorkspaceListFoldersRpc,
  WsWorkspaceScanFoldersRpc,
  WsWorkspaceTaskFolderRpc,
  WsWorkspaceAddTaskFolderRepositoryRpc,
  WsWorkspaceLayoutCommandsRpc,
  WsWorkspaceApproveLayoutCommandsRpc,
  WsWorkspaceFolderTrustRpc,
  WsWorkspaceSetFolderTrustRpc,
  WsFilesystemGetMetadataRpc,
  WsAgentSessionsScanRpc,
  WsAgentSessionsImportRpc,
  WsAssetsCreateUrlRpc,
  WsAssetsPersistChatAttachmentsRpc,
  WsAttachmentsCreateUploadUrlRpc,
  WsAttachmentsDeleteRpc,
  WsMcpAppsCallToolRpc,
  WsMcpAppsToolInfoRpc,
  WsMcpAppsReadResourceRpc,
  WsMcpAppsUpdateModelContextRpc,
  WsProviderUploadFeedbackRpc,
  WsProviderMcpSignInStartRpc,
  WsProviderMcpSignInCompleteRpc,
  WsMcpGatewayServersRpc,
  WsMcpServerIconsRpc,
  WsMcpGatewaySignInStartRpc,
  WsMcpGatewaySignInCompleteRpc,
  WsMcpGatewaySignOutRpc,
  WsSubscribeVcsStatusRpc,
  WsSubscribeVcsBranchRpc,
  WsVcsRefreshBranchRpc,
  WsSubscribeWorktreeSetupRpc,
  WsWorktreeSetupCancelRpc,
  WsVcsPullRpc,
  WsVcsRefreshStatusRpc,
  WsGitRunStackedActionRpc,
  WsGitResolvePullRequestRpc,
  WsGitPreparePullRequestThreadRpc,
  WsVcsListRefsRpc,
  WsVcsCreateWorktreeRpc,
  WsVcsRemoveWorktreeRpc,
  WsVcsCreateRefRpc,
  WsVcsSwitchRefRpc,
  WsVcsInitRpc,
  WsReviewGetBranchCommitsRpc,
  WsReviewGetDiffPreviewRpc,
  WsReviewGetDiffFileContentsRpc,
  WsTerminalOpenRpc,
  WsTerminalAttachRpc,
  WsTerminalObserveRpc,
  WsTerminalWriteRpc,
  WsTerminalResizeRpc,
  WsTerminalClearRpc,
  WsTerminalCloseRpc,
  WsSubscribeTerminalMetadataRpc,
  WsPreviewOpenRpc,
  WsPreviewResizeRpc,
  WsPreviewAdjustRpc,
  WsPreviewCloseRpc,
  WsPreviewListRpc,
  WsPreviewClearProfileRpc,
  WsPreviewReportProfilesRpc,
  WsPreviewReportStatusRpc,
  WsSubscribePreviewEventsRpc,
  WsSubscribeHtmlPreviewThemeRpc,
  WsCanvasSubscribeAgentRequestsRpc,
  WsCanvasReportRpc,
  WsPreviewStopLocalServerRpc,
  WsSubscribeDiscoveredLocalServersRpc,
  WsDeviceConfigureRpc,
  WsComputerUseStatusRpc,
  WsComputerUseOpenPermissionsRpc,
  WsComputerUseResetPermissionsRpc,
  WsDeviceListRpc,
  WsDeviceTestHostRpc,
  WsDeviceEasAccountRpc,
  WsDeviceSimlockIdentityRpc,
  WsDeviceOpenRpc,
  WsDeviceCloseRpc,
  WsDeviceShutdownRpc,
  WsDeviceDetailRpc,
  WsDeviceActionRpc,
  WsSubscribeDeviceStateRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeAuthAccessRpc,
  WsAuthTriggerAddressesOnRevokeRpc,
  WsAuthChangedTriggerAddressesRpc,
  WsAuthDismissTriggerAddressRpc,
  WsSubscribeResourceTelemetryRpc,
  WsOrchestrationV2DispatchCommandRpc,
  WsOrchestrationV2GetWorkflowScriptRpc,
  WsOrchestrationV2GetNativeChildWorkRpc,
  WsOrchestrationV2StopWorkflowRpc,
  WsOrchestrationV2ForceStopThreadRpc,
  WsOrchestrationV2GetTurnItemRpc,
  WsOrchestrationV2GetTurnDiffRpc,
  WsOrchestrationV2GetFullThreadDiffRpc,
  WsOrchestrationV2SearchThreadsRpc,
  WsOrchestrationV2SearchThreadRpc,
  WsOrchestrationV2SearchThreadStreamRpc,
  WsOrchestrationV2GetArchivedShellSnapshotRpc,
  WsOrchestrationV2GetThreadFamilyRpc,
  WsOrchestrationV2GetThreadTitlesRpc,
  WsOrchestrationV2GetThreadLinkMetadataRpc,
  WsOrchestrationV2GetWorktreeThreadIdsRpc,
  WsOrchestrationV2GetOlderSettledThreadsRpc,
  WsOrchestrationV2GetThreadProjectionRpc,
  WsOrchestrationV2LaunchThreadRpc,
  WsOrchestrationV2SubscribeShellRpc,
  WsOrchestrationV2SubscribeThreadRpc,
  WsOrchestrationV2SubscribeCommandOutputRpc,
  WsOrchestrationV2SubscribePromptSuggestionRpc,
  WsOrchestrationV2GetThreadContextRpc,
  WsOrchestrationV2ControlThreadContextRpc,
);

export const WsRpcGroup = WsRpcGroupRaw.middleware(RpcScopeAuthorization);
