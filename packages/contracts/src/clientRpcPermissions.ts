// 职责：声明需要客户端提前校验作用域的 RPC 方法及其授权范围。
// 边界：只做客户端增量权限映射，最终授权仍由服务端强制。
// 不变量：写控制与受限读方法必须显式声明作用域，且不与服务端授权映射冲突。
import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.authTriggerAddressesOnRevoke]: AuthAccessWriteScope,
  [WS_METHODS.authDismissTriggerAddress]: AuthAccessWriteScope,
  // Running admission probes spends the instance's endpoint key on the owner's wallet.
  // Discovery sends the instance's stored key to the endpoint it is saved for.
  [WS_METHODS.providerDiscoverModels]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // Signing in to a gateway (NOEXP, Berserk) writes provider instances holding the account's gateway keys.
  [WS_METHODS.serverNoexpLogin]: AuthProvidersManageScope,
  [WS_METHODS.serverNoexpKeyLogin]: AuthProvidersManageScope,
  [WS_METHODS.serverNoexpSetCustomModels]: AuthProvidersManageScope,
  [WS_METHODS.serverNoexpLogout]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewayLogin]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewayKeyLogin]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewaySetCustomModels]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewayLogout]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewayDeviceStart]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewayDevicePoll]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewaySendVerifyCode]: AuthProvidersManageScope,
  [WS_METHODS.serverGatewayRegister]: AuthProvidersManageScope,
  // Global AGENTS.md and CLAUDE.md steer every agent session on this machine.
  [WS_METHODS.serverWriteGlobalInstructions]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Whoever answers for a board tells the thread's agent what is on it and what its edits did.
  [WS_METHODS.canvasSubscribeAgentRequests]: AuthOrchestrationOperateScope,
  [WS_METHODS.canvasReport]: AuthOrchestrationOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Both change what an agent can reach on the machine, as the setting itself does.
  [WS_METHODS.computerUseOpenPermissions]: AuthSettingsWriteScope,
  [WS_METHODS.computerUseResetPermissions]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  [WS_METHODS.roomsCreateBot]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsUpdateBot]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsOpenDirectChat]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsAddMember]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsRemoveMember]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsAddFolder]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsRemoveFolder]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsSummon]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsPostMessage]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsArchive]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsUnarchive]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsAcceptPending]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsUpdateMemberHeartbeat]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsRunHeartbeatNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.openClawCreateBot]: AuthOrchestrationOperateScope,
  [WS_METHODS.openClawUpdateBotIdentity]: AuthOrchestrationOperateScope,
  [WS_METHODS.openClawSetBotPaused]: AuthOrchestrationOperateScope,
  [WS_METHODS.openClawWriteBotMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.openClawUpsertBotSchedule]: AuthOrchestrationOperateScope,
  [WS_METHODS.openClawBindMcpChannel]: AuthOrchestrationOperateScope,
  // Pins and notes shape what every bot member reads next; reading them is not guarded here.
  [WS_METHODS.roomsAddPin]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsRemovePin]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsAddBotNote]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsUpdateBotNote]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsRemoveBotNote]: AuthOrchestrationOperateScope,
  // A summary rebuild and a member session rotation change what every member reads next.
  [WS_METHODS.roomsRebuildSummary]: AuthOrchestrationOperateScope,
  [WS_METHODS.roomsRotateMemberSession]: AuthOrchestrationOperateScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.workspaceSetFolderTrust]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // On-demand context reads and compaction/clear controls stay behind thread grants.
  [ORCHESTRATION_V2_WS_METHODS.getThreadContext]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.controlThreadContext]: AuthOrchestrationOperateScope,
  // A start spends this environment's providers on the run it begins.
  [WS_METHODS.workflowsStart]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // A start spends this environment's providers on the child threads it begins.
  [WS_METHODS.dynamicWorkflowStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowApprove]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowDeny]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowStop]: AuthOrchestrationOperateScope,
  // Pausing in place, resuming a paused run, and stopping or restarting one agent each
  // decide what the run's agents do next.
  [WS_METHODS.dynamicWorkflowPause]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowResumePaused]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowStopAgent]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowRestartAgent]: AuthOrchestrationOperateScope,
  [WS_METHODS.dynamicWorkflowResume]: AuthOrchestrationOperateScope,
  // Listing saved commands is a read; saving one writes a file into the project.
  [WS_METHODS.dynamicWorkflowSave]: AuthOrchestrationOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
