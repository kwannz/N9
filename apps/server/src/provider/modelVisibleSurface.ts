// 职责：集中登记仓库内全部模型可见文本来源，生成确定性的字节数与 SHA-256 清单并支持前后对比。
// 边界：供 AgentContextBudget.test.ts 与 scripts/model-visible-snapshot.ts 调用；新增模型可见文本的单元必须在此登记。
// 不变量：相同代码基线下任意两次导出的条目顺序、字节数与 SHA-256 逐字节一致，不含时间戳、随机值或机器路径。
// oxlint-disable-next-line effecttsgo/node-builtin-import -- deterministic synchronous SHA-256 digest of UTF-8 snapshot strings.
import * as NodeCrypto from "node:crypto";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BotId,
  ComputerUseErrorCode,
  MessageId,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
} from "@n9tools/contracts";
import { McpProviderSessions } from "@n9tools/provider-core/server/McpProviderSessions";
import {
  N9_CODE_BROWSER_TOOL_INSTRUCTIONS,
  N9_CODE_COMPUTER_TOOL_INSTRUCTIONS,
  N9_CODE_COMPUTER_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  N9_CODE_DEVICE_TOOL_INSTRUCTIONS,
  N9_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  N9_CODE_ORCHESTRATION_INSTRUCTIONS,
  n9AcpPromptWithInstructions,
  n9CodeOrchestrationSections,
  n9OrchestrationPrompt,
  n9OrchestrationSystemPrompt,
} from "@n9tools/provider-core/server/orchestrationInstructions";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "@n9tools/provider-core/server/textGenerationPrompts";
import {
  buildRuntimeInstructions,
  buildWorkspaceInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@n9tools/provider-core/server/runtimeInstructions";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line n9code/no-raw-mcp-registration -- read-only inspection of McpHttpServer's registered tool schemas for model-visible snapshots.
import { McpSchema, McpServer } from "effect/ai";

import { WORKER_CONTRACT } from "@n9tools/pstack/workerContract";
import { PI_N9_MCP_EXTENSION_SOURCE } from "@n9tools/provider-pi/server/mcpExtensionSource";
import { buildSummaryRequest, serializeMessagesForSummary } from "@n9tools/harness-core/compaction";
import {
  renderInstructionSections,
  renderPathRulesReminder,
  renderSystemReminder,
  N9_HARNESS_IDENTITY,
} from "@n9tools/harness-core/context";
import { deniedByPolicyMessage } from "@n9tools/harness-core/permissions";
import { toolContractModelVisibleText } from "../../../../packages/harness-core/src/tools/modelVisible.ts";
import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DynamicWorkflowService } from "../dynamicWorkflows/DynamicWorkflowService.ts";
import { computerGuide } from "../mcp/toolkits/computer/guide.ts";
import { computerRecoverySteps } from "../mcp/toolkits/computer/recovery.ts";
import { DYNAMIC_WORKFLOW_GUIDE } from "../mcp/toolkits/dynamicWorkflow/guide.ts";
import { DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES } from "../mcp/toolkits/dynamicWorkflow/handlers.ts";
import { dynamicWorkflowToolVisible } from "../mcp/toolkits/dynamicWorkflow/tools.ts";
import { ComputerUseService } from "../computerUse/ComputerUseService.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { IssueService } from "../issue/IssueService.ts";
import { correctionPrompt } from "../dynamicWorkflows/agentPort.ts";
import { workflowPermissionReminder } from "../dynamicWorkflows/permissionReminder.ts";
import { resultEnvelope } from "../dynamicWorkflows/projection.ts";
import { RoomService } from "../rooms/RoomService.ts";
import { ContextHubService } from "../contextHub/ContextHubService.ts";
import { DispatchService } from "../dispatch/DispatchService.ts";
import { renderRoomContextBlock, type RoomContextBlockInput } from "../rooms/roomContextBlock.ts";
import { buildRoomSummary } from "../rooms/roomSummary.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import {
  GATE_TEXT_SNAPSHOT_SAMPLE,
  gateContinuationMessage,
  gateExhaustedNotice,
} from "../orchestration-v2/turnEndGateText.ts";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { PROBES, PROBE_IDS } from "@n9tools/harness-core/conformance/probes";
import { Workflows } from "../workflows/Workflows.ts";
import { ROUTE_SYSTEM, ROUTE_SYSTEM_FORCED } from "../workflows/process/router.ts";
import {
  ARENA_NO_WINNER_BRIEF,
  ULTRACODE_RUBRIC,
  ULTRACODE_WORKFLOWS_OFF_NOTICE,
  arenaHandoffBrief,
} from "../workflows/process/ultracode.ts";
import { VERIFICATION_BRIEF_PREFIX } from "../workflows/builtin/playbooks/runner.ts";
import { candidateBrief, judgeBrief } from "../workflows/builtin/arena.ts";
import { CONTINUE_THREAD_BRIEF } from "../workflows/builtin/briefs.ts";
import { clarificationEvaluationBrief } from "../workflows/builtin/clarifyExecutor.ts";
import {
  greenfieldBootstrapBrief,
  greenfieldBootstrapRetryBrief,
} from "../workflows/builtin/greenfield.ts";
import { intentBrief, reviewerBrief, verifierBrief } from "../workflows/builtin/interrogate.ts";
import { PROCESS_MODEL_VISIBLE_TEXT } from "../workflows/builtin/playbooks/briefs.ts";
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_TASK_BUDGET,
  evaluationBrief as recursiveDevEvaluationBrief,
  implementationBrief as recursiveDevImplementationBrief,
  resolverBrief as recursiveDevResolverBrief,
  scriptVerificationBrief as recursiveDevScriptVerificationBrief,
} from "../workflows/builtin/recursiveDev.ts";
import { retryBrief, workerBrief } from "../workflows/builtin/swarm.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";

const REPO_ROOT_URL = new URL("../../../..", import.meta.url);

export const ModelVisibleSurfaceEntrySchema = Schema.Struct({
  id: Schema.String,
  bytes: Schema.Number,
  sha256: Schema.String,
});
export type ModelVisibleSurfaceEntry = typeof ModelVisibleSurfaceEntrySchema.Type;

export const ModelVisibleSurfaceSnapshotSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  entries: Schema.Array(ModelVisibleSurfaceEntrySchema),
});
export type ModelVisibleSurfaceSnapshot = typeof ModelVisibleSurfaceSnapshotSchema.Type;

export interface ModelVisibleSurfaceDiffItem {
  readonly id: string;
  readonly kind: "added" | "removed" | "changed";
  readonly before: ModelVisibleSurfaceEntry | null;
  readonly after: ModelVisibleSurfaceEntry | null;
}

// The compaction prompt lives in harness-core and is not a dependency of apps/server; extract the
// literal so the snapshot records the model-visible text rather than the file's comments.
const extractCompactionSummaryPrompt = (source: string): string => {
  const match = /export const COMPACTION_SUMMARY_PROMPT = `([\s\S]*?)`;/.exec(source);
  if (match?.[1] === undefined) {
    throw new Error(
      "Could not find COMPACTION_SUMMARY_PROMPT in the harness-core compaction prompt.",
    );
  }
  return match[1];
};

/**
 * Role fallback declarations are module-private in OrchestratorMcpService, but their template
 * literals are model-visible through `delegate_task`. Snapshot the literal text, not a copy.
 */
const extractRoleModelDeclarations = (source: string): string => {
  const names = [
    "roleFallbackDeclaration",
    "roleInheritDeclaration",
    "roleUnusableDeclaration",
  ] as const;
  return names
    .map((name) => {
      const match = new RegExp(`const ${name} =[\\s\\S]*?=>\\s*\`([\\s\\S]*?)\`;`).exec(source);
      if (match?.[1] === undefined) {
        throw new Error(`Could not find ${name} in OrchestratorMcpService.`);
      }
      return match[1];
    })
    .join("\n---\n");
};

/**
 * The built-in deep-research script runs inside QuickJS, so its prompts cannot be imported.
 * Snapshot each `agent(...)`/`ask(...)` prompt array verbatim; that over-approximates the static
 * text with the concatenated variables, which keeps any prompt edit visible to the comparison.
 */
const extractDeepResearchPrompts = (source: string): string => {
  const markers = [
    '"Plan a web research run.',
    '"Research one angle with web search.',
    '"Verify one claim independently.',
  ];
  return markers
    .map((marker) => {
      const markerIndex = source.indexOf(marker);
      const start = markerIndex < 0 ? -1 : source.lastIndexOf("[", markerIndex);
      // The closing `].join` distinguishes the prompt array from a nested `.join` call.
      const close = markerIndex < 0 ? -1 : source.indexOf('].join("\\n")', markerIndex);
      if (markerIndex < 0 || start < 0 || close < 0) {
        throw new Error(`Could not find the deep-research prompt ${marker} in deepResearch.js.`);
      }
      return source.slice(start, close + '].join("\\n")'.length);
    })
    .join("\n---\n");
};

/**
 * Deep-research's limits and the three schemas it hands to `agent()` are model-visible: a schema
 * field name or a `maxItems` bound changes what the model answers. Slice the declarations that
 * carry them straight out of the script, which QuickJS keeps unimportable.
 */
const extractDeepResearchLimits = (source: string): string => {
  const start = source.indexOf("const MAX_ANGLES");
  const end = source.indexOf("function asText");
  if (start < 0 || end <= start) {
    throw new Error("Could not find the deep-research limits and schemas in deepResearch.js.");
  }
  return source.slice(start, end).trimEnd();
};

/** Pulls the single-quoted literal that contains `marker`; provider adapters keep these private. */
const extractQuotedTextContaining = (source: string, marker: string): string => {
  const markerIndex = source.indexOf(marker);
  let start = markerIndex;
  while (start >= 0 && source[start] !== "'") start -= 1;
  let end = markerIndex;
  while (end < source.length && (source[end] !== "'" || source[end - 1] === "\\")) end += 1;
  if (markerIndex < 0 || start < 0 || end >= source.length) {
    throw new Error(`Could not find the quoted model-visible text ${marker}.`);
  }
  return source.slice(start + 1, end);
};

/** Pulls the double-quoted literal that contains `marker`; the playbook runner keeps these private. */
const extractDoubleQuotedTextContaining = (source: string, marker: string): string => {
  const markerIndex = source.indexOf(marker);
  let start = markerIndex;
  while (start >= 0 && source[start] !== '"') start -= 1;
  let end = markerIndex;
  while (end < source.length && (source[end] !== '"' || source[end - 1] === "\\")) end += 1;
  if (markerIndex < 0 || start < 0 || end >= source.length) {
    throw new Error(`Could not find the double-quoted model-visible text ${marker}.`);
  }
  return source.slice(start + 1, end);
};

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const sha256Hex = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

// Registration only stores tool definitions, so the handlers' services are never called.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AnalyticsService)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(RoomService)({}),
  Layer.mock(ContextHubService)({}),
  Layer.mock(DispatchService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  ThreadViewers.layer,
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(DynamicWorkflowService)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderInstanceRegistry)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest("/repo", { prefix: "n9-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ComputerUseService)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService)({}),
  HandoffTestkit.layerUnused,
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)));

// Both sit outside `layerTools`, so merge them here. Ordinary threads never list the tool search pair,
// which stays out of the budget. They do list the computer tools, which have a budget entry of their own.
export const layerModelVisibleSurface = Layer.mergeAll(
  McpHttpServer.layerTools,
  McpHttpServer.layerToolSearch,
  McpHttpServer.layerComputerToolkit,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(toolHandlerServices),
);

const claudeSystemAppendText = (
  tools: {
    readonly browserToolsAvailable?: boolean;
    readonly deviceToolsAvailable?: boolean;
  } = {},
): string => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "n9-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    computerToolsAvailable: true,
    ...tools,
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContextText = (): string =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true, computer: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

type McpServerInstance = Context.Service.Shape<typeof McpServer.McpServer>;

/**
 * The budget's baseline is a thread without Labs, C11 or a forge: tools gated on those stay out.
 * The dynamic workflow tool is measured separately so its listing cost is explicit (P76-2).
 */
const mcpToolJsonEntry = ({ tool }: McpServerInstance["tools"][number]) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
});

const isComputerTool = ({ annotations }: McpServerInstance["tools"][number]) =>
  Context.getOrUndefined(annotations, McpSchema.EnabledWhen) ===
  McpInvocationContext.hiddenWithoutComputer;

/** The failure texts the recovery steps branch on, next to a plain one. */
const COMPUTER_FAILURE_SAMPLES = [
  "message",
  "Accessibility permission is missing.",
  "Screen Recording permission is missing.",
  "target_elevated",
  "The input may already have been delivered.",
  "restoreWindow was requested but the target is still not focused.",
  "window_not_responding",
  "Element 4 is covered by a sheet.",
  "Element 4 is out of view.",
];

const computerRecoveryText = (): string =>
  ComputerUseErrorCode.literals
    .map((code) => {
      const steps = COMPUTER_FAILURE_SAMPLES.flatMap((message) =>
        computerRecoverySteps(code, message),
      );
      return [code, ...new Set(steps)].join("\n");
    })
    .join("\n---\n");

const computerToolListJsonText = (mcp: McpServerInstance): string =>
  JSON.stringify(mcp.tools.filter(isComputerTool).map(mcpToolJsonEntry));

const mcpToolListJsonText = (mcp: McpServerInstance, includeDynamicWorkflow = false): string =>
  JSON.stringify(
    mcp.tools
      .filter((entry) => {
        const { annotations, tool } = entry;
        if (isComputerTool(entry)) return false;
        // A thread outside deferred mode lists everything except the search/proxy pair.
        if (tool.name === McpToolExposure.TOOL_SEARCH || tool.name === McpToolExposure.TOOL_CALL) {
          return false;
        }
        const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
        return (
          enabledWhen !== McpInvocationContext.hiddenFromThreads &&
          enabledWhen !== McpInvocationContext.linkedCallersOnly &&
          enabledWhen !== McpInvocationContext.hiddenUnlessRoomMember &&
          (includeDynamicWorkflow || enabledWhen !== dynamicWorkflowToolVisible)
        );
      })
      .map(mcpToolJsonEntry),
  );

/**
 * What a deferred-proxy session lists: the core direct tools plus the tool_search/tool_call
 * definitions. The exposure service owns that set; ask it instead of duplicating the names.
 */
const mcpToolListDeferredProxyJsonText = (mcp: McpServerInstance): string => {
  const exposure = McpToolExposure.make(
    () =>
      mcp.tools.map(({ tool }) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
      })),
    () => Effect.void,
  );
  return JSON.stringify(
    mcp.tools
      .filter(({ tool }) => exposure.isListed("model-visible-surface", tool.name, "deferred-proxy"))
      .map(mcpToolJsonEntry),
  );
};

const roomSummarySample = buildRoomSummary({
  room: {
    roomId: "room:sample",
    roomName: "sample",
    replyPolicy: "mentions",
    handoffLimit: 12,
  },
  members: [
    { memberId: "human:host", name: "You", kind: "human" },
    { memberId: "bot:sample", name: "sample", kind: "bot" },
  ],
  status: { epoch: 1, paused: false, stopReason: null },
  ledger: {
    items: [
      {
        kind: "owe_answer",
        memberId: RoomMemberId.make("bot:sample"),
        counterpartMemberId: RoomMemberId.make("human:host"),
        workId: MessageId.make("room:work-1"),
        summary: "review the patch",
        createdAt: "2026-12-13T00:00:00.000Z",
      },
    ],
  },
  openAsks: [
    {
      askId: "room:ask-1",
      askerMemberId: RoomMemberId.make("human:host"),
      targetMemberId: RoomMemberId.make("bot:sample"),
      epoch: 1,
      sourceMessageId: MessageId.make("room:msg-1"),
      question: "is main affected?",
      createdAt: "2026-12-13T00:00:00.000Z",
    },
  ],
  openTells: [],
  messages: [
    {
      messageId: "room:msg-1",
      author: { kind: "human", name: "You" },
      role: "user",
      text: "review the patch and cite the failing test",
      createdAt: "2026-12-13T00:00:00.000Z",
    },
    {
      messageId: "room:msg-2",
      author: { kind: "bot", botId: BotId.make("bot:sample"), name: "sample" },
      role: "assistant",
      text: "The parser test fails on the tokenizer snapshot.",
      createdAt: "2026-12-13T00:00:01.000Z",
      handoff: {
        done: "found the failing parser test",
        evidence: [{ kind: "url", url: "https://example.com/pr/1" }],
        openQuestions: ["does main need the same fix?"],
        nextStep: "ask the host to confirm the backport",
      },
    },
  ],
  pins: [
    {
      pinId: "pin:1",
      roomId: RoomId.make("room:sample"),
      text: "keep the parser tests green",
      author: { kind: "human", name: "You" },
      createdAt: "2026-12-13T00:00:00.000Z",
    },
  ],
}).text;

// A fixed room state keeps the registered text deterministic; live blocks vary with stored state,
// but every section label, envelope shape and pointer line comes from this renderer.
const roomContextSampleInput = (budget?: {
  readonly fixedBytes: number;
  readonly incrementalBytes: number;
}): RoomContextBlockInput => ({
  identity: {
    roomId: RoomId.make("room:sample"),
    roomName: "sample",
    replyPolicy: "mentions",
    handoffLimit: 12,
    epoch: 1,
    paused: false,
    botId: "bot:sample",
    botName: "sample",
    persona: "Review changes and cite the failing test.",
    runtimeModeLimit: "auto-accept-edits",
    members: [
      { memberId: "human:host", name: "You", kind: "human" },
      { memberId: "bot:sample", name: "sample", kind: "bot" },
    ],
    folders: [
      { projectId: "project:app", name: "app", home: true, current: false },
      { projectId: "project:docs", name: "docs", home: false, current: true },
    ],
    admin: true,
  },
  ledger: {
    items: [
      {
        kind: "owe_answer",
        memberId: RoomMemberId.make("bot:sample"),
        counterpartMemberId: RoomMemberId.make("human:host"),
        workId: MessageId.make("room:work-1"),
        summary: "review the patch",
        createdAt: "2026-12-13T00:00:00.000Z",
      },
      {
        kind: "await_answer",
        memberId: RoomMemberId.make("human:host"),
        counterpartMemberId: RoomMemberId.make("bot:sample"),
        workId: MessageId.make("room:work-2"),
        summary: "is main affected?",
        createdAt: "2026-12-13T00:00:01.000Z",
      },
      {
        kind: "received_handoff",
        memberId: RoomMemberId.make("bot:sample"),
        counterpartMemberId: RoomMemberId.make("human:host"),
        workId: MessageId.make("room:work-3"),
        summary: "found the failing parser test",
        createdAt: "2026-12-13T00:00:02.000Z",
      },
    ],
  },
  notes: [
    {
      noteId: "note:1",
      botId: BotId.make("bot:sample"),
      text: "always cite the failing test",
      source: "person",
      createdAt: "2026-12-13T00:00:00.000Z",
    },
  ],
  // RoomService hardcodes no conclusions today; pointers cover the reachable incremental labels.
  conclusions: [],
  pointers: [
    {
      messageId: "room:msg-1",
      author: "You",
      kind: "ask",
      text: "is main affected?",
    },
    {
      messageId: "room:msg-2",
      author: "sample",
      kind: "handoff",
      text: "The parser test fails on the tokenizer snapshot.",
    },
  ],
  pins: [
    {
      pinId: "pin:1",
      roomId: RoomId.make("room:sample"),
      text: "keep the parser tests green",
      author: { kind: "human", name: "You" },
      createdAt: "2026-12-13T00:00:00.000Z",
    },
  ],
  summary: {
    text: roomSummarySample,
    watermark: { messageCount: 2, lastMessageId: "room:msg-2" },
  },
  roomMessageIds: new Set([
    "room:work-1",
    "room:work-2",
    "room:work-3",
    "room:msg-1",
    "room:msg-2",
  ]),
  ...(budget === undefined ? {} : { budget }),
});

const roomContextBlockText = (): string => renderRoomContextBlock(roomContextSampleInput()).text;

// A budget this small drops whole units, which is the only way the omission marker reaches a model.
const roomContextOmittedText = (): string =>
  renderRoomContextBlock(roomContextSampleInput({ fixedBytes: 4_096, incrementalBytes: 400 })).text;

const orchestrationInstructionsText = (): string =>
  [
    ...n9CodeOrchestrationSections(true, { themeRouting: false }),
    ...n9CodeOrchestrationSections(false, { themeRouting: true }),
    N9_CODE_ORCHESTRATION_INSTRUCTIONS,
    N9_CODE_BROWSER_TOOL_INSTRUCTIONS,
    N9_CODE_DEVICE_TOOL_INSTRUCTIONS,
    N9_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
    N9_CODE_COMPUTER_TOOL_INSTRUCTIONS,
    N9_CODE_COMPUTER_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
    n9AcpPromptWithInstructions({
      prompt: "task",
      state: {
        interactionMode: "default",
        hasN9Mcp: true,
        hasDeviceTools: true,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
      },
    }),
    n9AcpPromptWithInstructions({
      prompt: "task",
      state: {
        interactionMode: "plan",
        hasN9Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    }),
    buildRuntimeInstructions({
      harness: "Claude",
      agentFeedback: "off",
      model: "claude-opus-5-5",
      modelName: "Opus 5.5",
      reasoningEffort: "high",
    }),
    buildRuntimeInstructions({
      harness: "Claude",
      agentFeedback: "on-request",
    }),
    buildRuntimeInstructions({
      harness: "Claude",
      agentFeedback: "auto",
    }),
    buildWorkspaceInstructions({
      cwd: "/workspace/app",
      workspace: {
        folders: [
          { name: "app", path: "/workspace/app", isGitRepository: true },
          { name: "docs", path: "/workspace/docs", isGitRepository: false },
        ],
        extraRoots: [],
      },
    }),
    taskPrompt({ task: "Implement feature", role: "general" }),
    taskPrompt({ task: "Implement feature", role: "implementation" }),
    // Cursor rides its instructions on the user prompt; these samples pin the wrapper tags and
    // the order in which provider instructions join the first turn.
    n9OrchestrationPrompt({
      prompt: "task",
      hasN9Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
      providerInstructions: "Provider-specific guidance.",
      providerInstructionsDelivered: false,
    }),
    n9OrchestrationPrompt({
      prompt: "task",
      hasN9Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
      providerInstructionsDelivered: true,
    }),
    n9OrchestrationSystemPrompt(true, true, true),
    n9OrchestrationSystemPrompt(true, false, false),
  ].join("\n---\n");

/** The fixed sentences and data envelope that `buildSummaryRequest` adds around the summary. */
const compactionSummaryUserPromptText = (): string =>
  buildSummaryRequest({
    messages: [
      { role: "user", content: "Keep the parser tests green. Do not edit src/parser.ts." },
      { role: "assistant", content: "Running the parser suite now." },
    ],
    requiredIdentifiers: ["src/parser.ts", "pnpm test parser"],
    previousSummary: "## Goal\nKeep the parser tests green.",
    customInstructions: "Focus on the tokenizer.",
    maxTokens: 2000,
    maxInputTokens: 8000,
  }).userPrompt;

/**
 * `serializeMessagesForSummary` writes the role labels, the tool-call/result headers, the
 * truncation marker and the omitted-message header itself. Snapshot them through the function so
 * a renamed label shows up as a surface change instead of hiding behind the prompt snapshot.
 */
const compactionSummarySerializationText = (): string =>
  [
    serializeMessagesForSummary(
      [
        { role: "system", content: "You are a coding agent." },
        { role: "user", content: "Keep the parser tests green." },
        {
          role: "assistant",
          content: [
            { type: "text", text: "I will run the parser suite." },
            { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "bash",
          content: "1 failed",
        },
      ],
      1_000,
    ),
    // A tight budget is the only way the truncation and elision markers become visible.
    serializeMessagesForSummary(
      [
        { role: "user", content: `Older request: ${"x".repeat(200)}` },
        { role: "user", content: `Newest request: ${"y".repeat(200)}` },
      ],
      120,
    ),
  ].join("\n---\n");

/** P21 renders these envelopes around dynamic reminders and instruction files. */
const harnessContextEnvelopeText = (): string =>
  [
    renderSystemReminder("Path-gated rules apply to the file you are editing."),
    renderSystemReminder(
      renderPathRulesReminder([
        {
          id: "parser",
          file: ".claude/rules/parser.md",
          realFile: "/workspace/app/.claude/rules/parser.md",
          body: "Run the parser tests after editing src/parser.ts.",
        },
      ]),
    ),
    renderInstructionSections([
      {
        path: "AGENTS.md",
        realPath: "/workspace/app/AGENTS.md",
        content: "Use pnpm test.",
        depth: 0,
      },
    ]),
  ].join("\n---\n");

/**
 * Text-generation prompts run on commit, PR, branch, title and review-guide requests. Fixed sample
 * inputs pin every static sentence and every conditional rule variant.
 */
const textGenerationPromptsText = (): string =>
  [
    buildCommitMessagePrompt({
      branch: "main",
      stagedSummary: "src/parser.ts | 4 ++--",
      stagedPatch: "diff --git a/src/parser.ts b/src/parser.ts",
      includeBranch: true,
    }).prompt,
    buildPrContentPrompt({
      baseBranch: "main",
      headBranch: "fix/parser",
      commitSummary: "fix: keep parser tokens",
      diffSummary: "src/parser.ts | 4 ++--",
      diffPatch: "diff --git a/src/parser.ts b/src/parser.ts",
    }).prompt,
    buildPrContentPrompt({
      baseBranch: "main",
      headBranch: "fix/parser",
      commitSummary: "fix: keep parser tokens",
      diffSummary: "src/parser.ts | 4 ++--",
      diffPatch: "diff --git a/src/parser.ts b/src/parser.ts",
      changeRequestTemplate: "## Summary\n\n## Testing",
    }).prompt,
    buildPrContentPrompt({
      baseBranch: "main",
      headBranch: "fix/parser",
      commitSummary: "fix: keep parser tokens",
      diffSummary: "src/parser.ts | 4 ++--",
      diffPatch: "diff --git a/src/parser.ts b/src/parser.ts",
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions: "Use short sentences.",
      },
    }).prompt,
    buildPrContentPrompt({
      baseBranch: "main",
      headBranch: "fix/parser",
      commitSummary: "fix: keep parser tokens",
      diffSummary: "src/parser.ts | 4 ++--",
      diffPatch: "diff --git a/src/parser.ts b/src/parser.ts",
      threadContext: "The parser test failed on the tokenizer snapshot.",
      producedBy: [{ model: "claude-opus-5-5", harness: "Claude Code" }],
    }).prompt,
    buildReviewGuidePrompt({
      number: 12,
      title: "Keep parser tokens",
      description: "Fixes the tokenizer regression.",
      baseBranch: "main",
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      settledReview: "The parser fix was reviewed.",
    }).prompt,
    buildReviewGuidePrompt({
      number: 13,
      title: "Wire the parser fix",
      description: "Uses the new tokenizer contract.",
      baseBranch: "main",
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      settledReview: "(nothing)",
      instructions: "Keep it short.",
      stack: [
        { number: 12, title: "Keep parser tokens", headSha: "0123456", state: "open" },
        { number: 13, title: "Wire the parser fix", headSha: "789abc0", state: "open" },
      ],
    }).prompt,
    buildBranchNamePrompt({ message: "Fix the parser regression" }).prompt,
    buildBranchNamePrompt({
      message: "Fix the parser regression",
      naming: { mode: "semantic", prefix: "", instructions: "" },
    }).prompt,
    buildBranchNamePrompt({
      message: "Fix the parser regression",
      naming: { mode: "custom", prefix: "", instructions: "Use the ticket number." },
    }).prompt,
    buildThreadTitlePrompt({
      message: "Fix the parser regression",
      projectTitle: "parser",
    }).prompt,
    buildThreadTitlePrompt({
      message: "Fix the parser regression and add tests",
      previousTitle: "Parser failure",
      projectTitle: "parser",
      instructions: "Name the subsystem.",
      linkedContext: "PR #42: Fix parser regression",
    }).prompt,
    buildThreadTitlePrompt({
      message: "Fix the parser regression after the fork",
      forkSource: { title: "Parser failure", history: "The parser test fails." },
    }).prompt,
  ].join("\n---\n");

export interface ModelVisibleTexts {
  readonly "claude-system-append": string;
  readonly "claude-system-append-with-browser-and-device-tools": string;
  readonly "codex-additional-context": string;
  readonly "compaction-summary-prompt": string;
  readonly "compaction-summary-serialization": string;
  readonly "computer-guide": string;
  readonly "computer-recovery-steps": string;
  readonly "computer-tool-list-json": string;
  readonly "dynamic-workflow-correction-prompt": string;
  readonly "dynamic-workflow-deep-research-limits": string;
  readonly "dynamic-workflow-deep-research-prompts": string;
  readonly "dynamic-workflow-guide": string;
  readonly "dynamic-workflow-handler-errors": string;
  readonly "dynamic-workflow-permission-reminder": string;
  readonly "dynamic-workflow-result-envelope": string;
  readonly "harness-conformance-probes": string;
  readonly "mcp-tool-list-deferred-proxy-json": string;
  readonly "mcp-tool-list-json": string;
  readonly "mcp-tool-list-with-dynamic-workflow-json": string;
  readonly "orchestration-instructions": string;
  readonly "pi-injected-extension-instructions": string;
  readonly "process-routing-prompt": string;
  readonly "process-verifier-brief": string;
  readonly "provider-background-wait-instructions": string;
  readonly "room-context-block": string;
  readonly "skill-n9-workflows": string;
  readonly "n9-harness-denied-by-policy": string;
  readonly "n9-harness-identity-prefix": string;
  readonly "n9-harness-reminder-and-instruction-envelopes": string;
  readonly "n9-harness-role-model-declarations": string;
  readonly "n9-harness-tool-contract": string;
  readonly "n9-harness-worker-contract": string;
  readonly "text-generation-prompts": string;
  readonly "ultracode-workflows-off-notice": string;
  readonly "workflow-builtin-briefs": string;
  readonly "turn-end-gate-continuation": string;
  readonly "turn-end-gate-exhausted-notice": string;
}

export const collectModelVisibleTexts = Effect.gen(function* () {
  const mcp = yield* McpServer.McpServer;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(REPO_ROOT_URL);
  const [
    workflowSkill,
    compactionPromptSource,
    orchestratorMcpSource,
    deepResearchSource,
    cursorSource,
    openCodeSource,
    verificationRunnerSource,
  ] = yield* Effect.all([
    fs.readFileString(path.join(repoRoot, "skills/n9-workflows/SKILL.md")),
    fs.readFileString(path.join(repoRoot, "packages/harness-core/src/compaction/prompt.ts")),
    fs.readFileString(path.join(repoRoot, "apps/server/src/mcp/OrchestratorMcpService.ts")),
    fs.readFileString(
      path.join(repoRoot, "apps/server/src/dynamicWorkflows/builtin/deepResearch.js"),
    ),
    fs.readFileString(path.join(repoRoot, "packages/provider-cursor/src/server/adapter.ts")),
    fs.readFileString(path.join(repoRoot, "packages/provider-opencode/src/server/v2/adapter.ts")),
    fs.readFileString(path.join(repoRoot, "apps/server/src/workflows/builtin/playbooks/runner.ts")),
  ]);
  const compactionPrompt = extractCompactionSummaryPrompt(compactionPromptSource);
  // The generated bundle is what Pi actually loads; reading the source file missed every
  // model-visible string inside the extension after P10 moved it.
  const piInstructions = [
    N9_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
    PULL_REQUEST_LINKING_INSTRUCTIONS,
    N9_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
    PI_N9_MCP_EXTENSION_SOURCE,
  ].join("\n\n");

  return {
    "claude-system-append": claudeSystemAppendText(),
    "claude-system-append-with-browser-and-device-tools": claudeSystemAppendText({
      browserToolsAvailable: true,
      deviceToolsAvailable: true,
    }),
    "codex-additional-context": codexAdditionalContextText(),
    // The system prompt alone misses buildSummaryRequest's fixed sentences and data envelope.
    "compaction-summary-prompt": [compactionPrompt, compactionSummaryUserPromptText()].join(
      "\n---\n",
    ),
    // The prompt is only half of it: every role label and elision marker the serialized
    // conversation carries is model-visible too, and none of them appear in the prompt.
    "compaction-summary-serialization": compactionSummarySerializationText(),
    "computer-guide": [
      ...(["darwin", "win32", "linux"] as const).map((platform) => computerGuide(platform, true)),
      computerGuide(undefined, false),
    ].join("\n---\n"),
    "computer-recovery-steps": computerRecoveryText(),
    "computer-tool-list-json": computerToolListJsonText(mcp),
    "dynamic-workflow-correction-prompt": [
      correctionPrompt(""),
      correctionPrompt("missing field: ok"),
    ].join("\n---\n"),
    "dynamic-workflow-deep-research-limits": extractDeepResearchLimits(deepResearchSource),
    "dynamic-workflow-deep-research-prompts": extractDeepResearchPrompts(deepResearchSource),
    "dynamic-workflow-guide": DYNAMIC_WORKFLOW_GUIDE,
    "dynamic-workflow-handler-errors": Object.values(DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES).join(
      "\n---\n",
    ),
    "dynamic-workflow-permission-reminder": (["small", "medium", "large", "unrestricted"] as const)
      .flatMap((scale) =>
        (["keyword", "ultracode"] as const).map((source) =>
          workflowPermissionReminder({ source, scale }),
        ),
      )
      .join("\n---\n"),
    "dynamic-workflow-result-envelope": resultEnvelope({
      runId: "run-sample",
      name: "sample",
      status: "completed",
      result: { ok: true },
    }).text,
    "harness-conformance-probes": PROBE_IDS.map(
      (id) => `${PROBES[id].title}\n${PROBES[id].prompt}`,
    ).join("\n\n"),
    "mcp-tool-list-deferred-proxy-json": mcpToolListDeferredProxyJsonText(mcp),
    "mcp-tool-list-json": mcpToolListJsonText(mcp),
    "mcp-tool-list-with-dynamic-workflow-json": mcpToolListJsonText(mcp, true),
    "orchestration-instructions": orchestrationInstructionsText(),
    "pi-injected-extension-instructions": piInstructions,
    "process-routing-prompt": [ROUTE_SYSTEM, ROUTE_SYSTEM_FORCED].join("\n---\n"),
    "process-verifier-brief": [
      VERIFICATION_BRIEF_PREFIX,
      extractDoubleQuotedTextContaining(verificationRunnerSource, "Return JSON with `evidence`"),
    ].join("\n"),
    "provider-background-wait-instructions": [
      extractQuotedTextContaining(cursorSource, "To wait for a background shell you started"),
      extractQuotedTextContaining(openCodeSource, "To wait for a background shell you started"),
    ].join("\n---\n"),
    "room-context-block": [roomContextBlockText(), roomContextOmittedText()].join("\n---\n"),
    "skill-n9-workflows": workflowSkill,
    "n9-harness-denied-by-policy": deniedByPolicyMessage("bash"),
    "n9-harness-identity-prefix": N9_HARNESS_IDENTITY,
    "n9-harness-reminder-and-instruction-envelopes": harnessContextEnvelopeText(),
    "n9-harness-role-model-declarations": extractRoleModelDeclarations(orchestratorMcpSource),
    "n9-harness-tool-contract": toolContractModelVisibleText(),
    "n9-harness-worker-contract": WORKER_CONTRACT.text,
    "text-generation-prompts": textGenerationPromptsText(),
    "ultracode-workflows-off-notice": ULTRACODE_WORKFLOWS_OFF_NOTICE,
    "workflow-builtin-briefs": [
      CONTINUE_THREAD_BRIEF,
      PROCESS_MODEL_VISIBLE_TEXT,
      intentBrief("Make thread search logarithmic."),
      reviewerBrief("The change makes search logarithmic.", "origin/main"),
      verifierBrief("The change makes search logarithmic.", [
        {
          title: "Linear scan",
          command: "pnpm test search",
          output: "900ms",
          expected: "10ms",
        },
      ]),
      candidateBrief("Make the thread list render 1,000 threads."),
      judgeBrief("Make the thread list render 1,000 threads.", ULTRACODE_RUBRIC, [
        { id: "candidate-0", summary: "virtualized the list", commit: "abc1234" },
      ]),
      ULTRACODE_RUBRIC.join("\n"),
      ARENA_NO_WINNER_BRIEF,
      arenaHandoffBrief({
        verdict: "winner",
        winner: { index: 1, vendor: "anthropic", commit: "abc1234" },
        candidates: [
          { index: 0, vendor: "openai", outcome: "failed" },
          { index: 1, vendor: "anthropic", outcome: "done" },
        ],
      }),
      workerBrief("Add dependency filtering.", {
        id: "filter",
        brief: "Only return issues whose blockers are closed.",
      }),
      retryBrief(
        "Add dependency filtering.",
        { id: "filter", brief: "Only return issues whose blockers are closed." },
        ["commit"],
      ),
      recursiveDevEvaluationBrief({
        task: "Add a rate-limit filter with a CLI flag and tests.",
        depth: 0,
        maxDepth: DEFAULT_MAX_DEPTH,
        budget: DEFAULT_TASK_BUDGET,
      }),
      recursiveDevImplementationBrief(
        "Add a rate-limit filter with a CLI flag and tests.",
        undefined,
      ),
      recursiveDevImplementationBrief(
        "Add a rate-limit filter with a CLI flag and tests.",
        "Verification failed: test exited 1.",
      ),
      recursiveDevScriptVerificationBrief([{ id: "test", command: "pnpm test" }]),
      recursiveDevResolverBrief({
        task: "Add a rate-limit filter with a CLI flag and tests.",
        childCommit: "0123456789abcdef0123456789abcdef01234567",
        files: ["src/filter.ts"],
      }),
      clarificationEvaluationBrief({
        task: "Build a CLI task runner.",
        workspaceSummary: "package.json",
        qaHistory: [],
        round: 0,
      }),
      greenfieldBootstrapBrief({
        workspaceRoot: "/workspace/demo",
        task: "Build a CLI task runner.",
        spec: {
          slug: "cli-task-runner",
          title: "CLI Task Runner",
          specMarkdown: "# CLI Task Runner",
          specPath: "docs/spec/cli-task-runner.md",
          proposedScripts: [{ id: "test", command: "pnpm test" }],
          rounds: 0,
          qaHistory: [],
        },
        approvedScripts: [{ id: "test", command: "pnpm test" }],
        project: "project-1",
      }),
      greenfieldBootstrapRetryBrief(
        {
          workspaceRoot: "/workspace/demo",
          task: "Build a CLI task runner.",
          spec: {
            slug: "cli-task-runner",
            title: "CLI Task Runner",
            specMarkdown: "# CLI Task Runner",
            specPath: "docs/spec/cli-task-runner.md",
            proposedScripts: [{ id: "test", command: "pnpm test" }],
            rounds: 0,
            qaHistory: [],
          },
          approvedScripts: [{ id: "test", command: "pnpm test" }],
          project: "project-1",
        },
        "Approved script test (pnpm test) exited 1.",
      ),
    ].join("\n---\n"),
    "turn-end-gate-continuation": [
      gateContinuationMessage(GATE_TEXT_SNAPSHOT_SAMPLE),
      gateContinuationMessage({ ...GATE_TEXT_SNAPSHOT_SAMPLE, exitCode: null, timedOut: true }),
      gateContinuationMessage({ ...GATE_TEXT_SNAPSHOT_SAMPLE, exitCode: null, timedOut: false }),
      gateContinuationMessage({ ...GATE_TEXT_SNAPSHOT_SAMPLE, output: "  \n" }),
    ].join("\n---\n"),
    "turn-end-gate-exhausted-notice": gateExhaustedNotice(GATE_TEXT_SNAPSHOT_SAMPLE.scriptName),
  } satisfies ModelVisibleTexts;
});

export const measureBudgetFromTexts = (texts: ModelVisibleTexts) => ({
  claudeSystemAppendBytes: utf8Bytes(texts["claude-system-append"]),
  codexAdditionalContextBytes: utf8Bytes(texts["codex-additional-context"]),
  computerToolListJsonBytes: utf8Bytes(texts["computer-tool-list-json"]),
  mcpToolListJsonBytes: utf8Bytes(texts["mcp-tool-list-json"]),
  mcpToolListWithDynamicWorkflowJsonBytes: utf8Bytes(
    texts["mcp-tool-list-with-dynamic-workflow-json"],
  ),
});

const snapshotFromModelVisibleTexts = (
  texts: Readonly<Record<string, string>>,
): ModelVisibleSurfaceSnapshot => ({
  schemaVersion: 1,
  entries: Object.keys(texts)
    .toSorted()
    .map((id) => {
      const value = texts[id] ?? "";
      return {
        id,
        bytes: utf8Bytes(value),
        sha256: sha256Hex(value),
      };
    }),
});

export const buildModelVisibleSnapshot = collectModelVisibleTexts.pipe(
  Effect.map(snapshotFromModelVisibleTexts),
);

export const compareModelVisibleSnapshots = (
  before: ModelVisibleSurfaceSnapshot,
  after: ModelVisibleSurfaceSnapshot,
): {
  readonly hasDiff: boolean;
  readonly diffs: ReadonlyArray<ModelVisibleSurfaceDiffItem>;
} => {
  const beforeMap = new Map(before.entries.map((entry) => [entry.id, entry]));
  const afterMap = new Map(after.entries.map((entry) => [entry.id, entry]));
  const allIds = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].toSorted();
  const diffs: Array<ModelVisibleSurfaceDiffItem> = [];

  for (const id of allIds) {
    const prev = beforeMap.get(id) ?? null;
    const next = afterMap.get(id) ?? null;
    if (prev === null && next !== null) {
      diffs.push({ id, kind: "added", before: null, after: next });
    } else if (prev !== null && next === null) {
      diffs.push({ id, kind: "removed", before: prev, after: null });
    } else if (
      prev !== null &&
      next !== null &&
      (prev.bytes !== next.bytes || prev.sha256 !== next.sha256)
    ) {
      diffs.push({ id, kind: "changed", before: prev, after: next });
    }
  }

  return { hasDiff: diffs.length > 0, diffs };
};
