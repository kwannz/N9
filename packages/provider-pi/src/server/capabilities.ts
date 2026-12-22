/**
 * 职责：Pi 的静态能力表，供 driver 在加载 adapter 之前回答能力查询。
 * 边界：只依赖 contracts 类型；不得 import adapter。
 * 不变量：内容是 adapter 使用的同一份常量，不允许出现第二份副本。
 */
import type { OrchestrationV2ProviderCapabilities } from "@n9tools/contracts";

export const PiProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    // Restart on mode changes so the permission hook retains one immutable lifetime policy.
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    // CommandPolicy requires a snapshot for rollback; rollbackThread returns the updated provider thread.
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Per-section capability overrides a Pi flavor (N9 Harness) may declare. */
export type PiAdapterCapabilityOverrides = {
  readonly [K in keyof OrchestrationV2ProviderCapabilities]?: Partial<
    OrchestrationV2ProviderCapabilities[K]
  >;
};

export function mergePiCapabilities(
  overrides: PiAdapterCapabilityOverrides | undefined,
): OrchestrationV2ProviderCapabilities {
  if (overrides === undefined) return PiProviderCapabilitiesV2;
  return {
    sessions: { ...PiProviderCapabilitiesV2.sessions, ...overrides.sessions },
    threads: { ...PiProviderCapabilitiesV2.threads, ...overrides.threads },
    turns: { ...PiProviderCapabilitiesV2.turns, ...overrides.turns },
    streaming: { ...PiProviderCapabilitiesV2.streaming, ...overrides.streaming },
    tools: { ...PiProviderCapabilitiesV2.tools, ...overrides.tools },
    approvals: { ...PiProviderCapabilitiesV2.approvals, ...overrides.approvals },
    planning: { ...PiProviderCapabilitiesV2.planning, ...overrides.planning },
    subagents: { ...PiProviderCapabilitiesV2.subagents, ...overrides.subagents },
    context: { ...PiProviderCapabilitiesV2.context, ...overrides.context },
    checkpointing: { ...PiProviderCapabilitiesV2.checkpointing, ...overrides.checkpointing },
    identity: { ...PiProviderCapabilitiesV2.identity, ...overrides.identity },
    runtimePolicy: { ...PiProviderCapabilitiesV2.runtimePolicy, ...overrides.runtimePolicy },
  };
}
