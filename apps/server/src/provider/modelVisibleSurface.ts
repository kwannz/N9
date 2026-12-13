// 职责：集中登记仓库内全部模型可见文本来源，生成确定性的字节数与 SHA-256 清单并支持前后对比。
// 边界：供 AgentContextBudget.test.ts 与 scripts/model-visible-snapshot.ts 调用；新增模型可见文本的单元必须在此登记。
// 不变量：相同代码基线下任意两次导出的条目顺序、字节数与 SHA-256 逐字节一致，不含时间戳、随机值或机器路径。
// oxlint-disable-next-line effecttsgo/node-builtin-import -- deterministic synchronous SHA-256 digest of UTF-8 snapshot strings.
import * as NodeCrypto from "node:crypto";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotId, MessageId, ProviderInstanceId, RoomId, RoomMemberId } from "@t4tools/contracts";
import { McpProviderSessions } from "@t4tools/provider-core/server/McpProviderSessions";
import {
  T4_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T4_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T4_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T4_CODE_ORCHESTRATION_INSTRUCTIONS,
  t4AcpPromptWithInstructions,
  t4CodeOrchestrationSections,
} from "@t4tools/provider-core/server/orchestrationInstructions";
import {
  buildRuntimeInstructions,
  buildWorkspaceInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t4tools/provider-core/server/runtimeInstructions";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line t4code/no-raw-mcp-registration -- read-only inspection of McpHttpServer's registered tool schemas for model-visible snapshots.
import { McpSchema, McpServer } from "effect/ai";

import { WORKER_CONTRACT } from "@t4tools/pstack/workerContract";
import { PI_T4_MCP_EXTENSION_SOURCE } from "@t4tools/provider-pi/server";
import { T4_HARNESS_IDENTITY } from "@t4tools/harness-core/context";
import { deniedByPolicyMessage } from "@t4tools/harness-core/permissions";
import { toolContractModelVisibleText } from "../../../../packages/harness-core/src/tools/modelVisible.ts";
import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DynamicWorkflowService } from "../dynamicWorkflows/DynamicWorkflowService.ts";
import { DYNAMIC_WORKFLOW_GUIDE } from "../mcp/toolkits/dynamicWorkflow/guide.ts";
import { DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES } from "../mcp/toolkits/dynamicWorkflow/handlers.ts";
import { dynamicWorkflowToolVisible } from "../mcp/toolkits/dynamicWorkflow/tools.ts";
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
import { renderRoomContextBlock } from "../rooms/roomContextBlock.ts";
import { buildRoomSummary } from "../rooms/roomSummary.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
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
import { PROBES, PROBE_IDS } from "@t4tools/harness-core/conformance/probes";
import { Workflows } from "../workflows/Workflows.ts";
import { ROUTE_SYSTEM } from "../workflows/process/router.ts";
import { VERIFICATION_BRIEF_PREFIX } from "../workflows/builtin/playbooks/runner.ts";
import { candidateBrief, judgeBrief } from "../workflows/builtin/arena.ts";
import { CONTINUE_THREAD_BRIEF } from "../workflows/builtin/briefs.ts";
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
  ServerConfig.layerTest("/repo", { prefix: "t4-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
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

export const layerModelVisibleSurface = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(toolHandlerServices),
);

const claudeSystemAppendText = (): string => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t4-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContextText = (): string =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

type McpServerInstance = Context.Service.Shape<typeof McpServer.McpServer>;

/**
 * The budget's baseline is a thread without Labs, C11 or a forge: tools gated on those stay out.
 * The dynamic workflow tool is measured separately so its listing cost is explicit (P76-2).
 */
const mcpToolListJsonText = (mcp: McpServerInstance, includeDynamicWorkflow = false): string =>
  JSON.stringify(
    mcp.tools
      .filter(({ annotations }) => {
        const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
        return (
          enabledWhen !== McpInvocationContext.hiddenFromThreads &&
          enabledWhen !== McpInvocationContext.linkedCallersOnly &&
          (includeDynamicWorkflow || enabledWhen !== dynamicWorkflowToolVisible)
        );
      })
      .map(({ tool }) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
  );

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
const roomContextBlockText = (): string =>
  renderRoomContextBlock({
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
    conclusions: [],
    pointers: [],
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
    roomMessageIds: new Set(["room:work-1"]),
  }).text;

const orchestrationInstructionsText = (): string =>
  [
    ...t4CodeOrchestrationSections(true, { themeRouting: false }),
    ...t4CodeOrchestrationSections(false, { themeRouting: true }),
    T4_CODE_ORCHESTRATION_INSTRUCTIONS,
    T4_CODE_BROWSER_TOOL_INSTRUCTIONS,
    T4_CODE_DEVICE_TOOL_INSTRUCTIONS,
    T4_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
    t4AcpPromptWithInstructions({
      prompt: "task",
      state: {
        interactionMode: "default",
        hasT4Mcp: true,
        hasDeviceTools: true,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
      },
    }),
    t4AcpPromptWithInstructions({
      prompt: "task",
      state: {
        interactionMode: "plan",
        hasT4Mcp: true,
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
  ].join("\n---\n");

export interface ModelVisibleTexts {
  readonly "claude-system-append": string;
  readonly "codex-additional-context": string;
  readonly "compaction-summary-prompt": string;
  readonly "dynamic-workflow-correction-prompt": string;
  readonly "dynamic-workflow-guide": string;
  readonly "dynamic-workflow-handler-errors": string;
  readonly "dynamic-workflow-permission-reminder": string;
  readonly "dynamic-workflow-result-envelope": string;
  readonly "harness-conformance-probes": string;
  readonly "mcp-tool-list-json": string;
  readonly "mcp-tool-list-with-dynamic-workflow-json": string;
  readonly "orchestration-instructions": string;
  readonly "pi-injected-extension-instructions": string;
  readonly "process-routing-prompt": string;
  readonly "process-verifier-brief": string;
  readonly "room-context-block": string;
  readonly "skill-t4-workflows": string;
  readonly "t4-harness-denied-by-policy": string;
  readonly "t4-harness-identity-prefix": string;
  readonly "t4-harness-tool-contract": string;
  readonly "t4-harness-worker-contract": string;
  readonly "workflow-builtin-briefs": string;
  readonly "turn-end-gate-continuation": string;
  readonly "turn-end-gate-exhausted-notice": string;
}

export const collectModelVisibleTexts = Effect.gen(function* () {
  const mcp = yield* McpServer.McpServer;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(REPO_ROOT_URL);
  const [workflowSkill, compactionPromptSource] = yield* Effect.all([
    fs.readFileString(path.join(repoRoot, "skills/t4-workflows/SKILL.md")),
    fs.readFileString(path.join(repoRoot, "packages/harness-core/src/compaction/prompt.ts")),
  ]);
  const compactionPrompt = extractCompactionSummaryPrompt(compactionPromptSource);
  // The generated bundle is what Pi actually loads; reading the source file missed every
  // model-visible string inside the extension after P10 moved it.
  const piInstructions = [
    T4_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
    PULL_REQUEST_LINKING_INSTRUCTIONS,
    T4_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
    PI_T4_MCP_EXTENSION_SOURCE,
  ].join("\n\n");

  return {
    "claude-system-append": claudeSystemAppendText(),
    "codex-additional-context": codexAdditionalContextText(),
    "compaction-summary-prompt": compactionPrompt,
    "dynamic-workflow-correction-prompt": [
      correctionPrompt(""),
      correctionPrompt("missing field: ok"),
    ].join("\n---\n"),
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
    "mcp-tool-list-json": mcpToolListJsonText(mcp),
    "mcp-tool-list-with-dynamic-workflow-json": mcpToolListJsonText(mcp, true),
    "orchestration-instructions": orchestrationInstructionsText(),
    "pi-injected-extension-instructions": piInstructions,
    "process-routing-prompt": ROUTE_SYSTEM,
    "process-verifier-brief": VERIFICATION_BRIEF_PREFIX,
    "room-context-block": roomContextBlockText(),
    "skill-t4-workflows": workflowSkill,
    "t4-harness-denied-by-policy": deniedByPolicyMessage("bash"),
    "t4-harness-identity-prefix": T4_HARNESS_IDENTITY,
    "t4-harness-tool-contract": toolContractModelVisibleText(),
    "t4-harness-worker-contract": WORKER_CONTRACT.text,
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
      judgeBrief(
        "Make the thread list render 1,000 threads.",
        ["keeps scrolling at 60fps"],
        [{ id: "candidate-0", summary: "virtualized the list", commit: "abc1234" }],
      ),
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
    ].join("\n---\n"),
    "turn-end-gate-continuation": gateContinuationMessage(GATE_TEXT_SNAPSHOT_SAMPLE),
    "turn-end-gate-exhausted-notice": gateExhaustedNotice(GATE_TEXT_SNAPSHOT_SAMPLE.scriptName),
  } satisfies ModelVisibleTexts;
});

export const measureBudgetFromTexts = (texts: ModelVisibleTexts) => ({
  claudeSystemAppendBytes: utf8Bytes(texts["claude-system-append"]),
  codexAdditionalContextBytes: utf8Bytes(texts["codex-additional-context"]),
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
