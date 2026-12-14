// 职责：验证上下文详情行的按需加载、拆解/摘要展示与带可选指令的 compact/clear 控制。
// 边界：隔离连接运行时与命令执行，只渲染 ThreadDetailsContext 组件并检查交互载荷。
// 不变量：展开前不请求上下文；控制命令必须携带 environmentId/threadId 且透传 trim 后指令。
import { deriveLatestContextWindowSnapshot } from "@t4tools/client-runtime/state/context-window";
import {
  ContextHandoffId,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadContext,
} from "@t4tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
// oxlint-disable t4code/no-mock-soup-in-tests -- 本切片要求验证上下文详情面板在按需 RPC/命令替身下的展开、拆解展示与 /compact、/clear 载荷，隔离真实连接。
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  context: null as OrchestrationV2ThreadContext | null,
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: () => true,
}));
vi.mock(
  import("@t4tools/client-runtime/rpc/thread-context"),
  () =>
    ({
      requestThreadContext: () => null,
      createThreadContextEnvironmentCommands: () => ({
        control: {
          __key: "control",
          label: "control",
          permissionAtom: () => ({ __key: "permission" }),
        },
      }),
    }) as never,
);
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label?: string; readonly __key?: string }) => {
    const key = command.__key ?? (command.label?.includes("read") ? "read" : "control");
    return (value: { readonly environmentId: string; readonly input: Record<string, unknown> }) => {
      state.calls.push({ command: key, value });
      if (key === "read") {
        return Promise.resolve(AsyncResult.success(state.context));
      }
      const action = value.input.action;
      return Promise.resolve(
        AsyncResult.success({
          sequence: 1,
          action,
          messageId: "message-1",
          runId: "run-1",
          delivery: "started",
          commandText: action === "compact" ? "/compact" : "/clear",
        }),
      );
    };
  }) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: () => null,
}));
import { render } from "../../../test/render";
import { ThreadDetailsContext } from "./ThreadDetailsContext";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread-1");
const at = "2026-03-17T19:12:28.000Z";

function contextFixture(): OrchestrationV2ThreadContext {
  const updatedAt = DateTime.makeUnsafe(at);
  return {
    threadId,
    boundary: {
      runOrdinal: 2,
      runId: RunId.make("run-2"),
      providerThreadId: null,
      reason: "fresh_context",
    },
    breakdown: {
      runs: 3,
      activeRuns: 0,
      messages: 5,
      turnItems: 12,
      contextHandoffs: 1,
      pendingHandoffs: 0,
      compactions: 1,
      messageBytes: 1_024,
      handoffSummaryBytes: 512,
      compactionSummaryBytes: 256,
    },
    latestCompaction: {
      turnItemId: TurnItemId.make("compaction-1"),
      status: "completed",
      driver: ProviderDriverKind.make("claudeAgent"),
      summary: "Kept the important work.",
      summaryBytes: 24,
      beforeTokenCount: 12_000,
      afterTokenCount: 3_000,
      updatedAt,
    },
    latestHandoff: {
      id: ContextHandoffId.make("handoff-1"),
      strategy: "full_thread_summary",
      status: "ready",
      targetRunId: RunId.make("run-3"),
      fromProviderThreadIds: [],
      toProviderThreadId: "provider-thread-1" as never,
      coveredRunOrdinals: { from: 1, to: 2 },
      summaryMessageId: MessageId.make("message-summary"),
      summaryText: "Handoff summary text",
      summaryBytes: 20,
      historyMessageCount: 2,
      omittedItems: 1,
      omittedItemIds: [],
      deliveryStatus: "injected",
      updatedAt,
    },
    omittedPointers: [
      {
        kind: "turn_item",
        id: TurnItemId.make("item-1"),
        source: "compaction",
      },
    ],
    updatedAt,
  } as OrchestrationV2ThreadContext;
}

it("loads context details on demand and sends compact/clear with optional instruction", async () => {
  state.calls = [];
  state.context = contextFixture();
  const usage = deriveLatestContextWindowSnapshot(
    [],
    {
      usedTokens: 750_000,
      maxTokens: 1_000_000,
      inputTokens: 1_000,
      cachedInputTokens: 600,
      updatedAt: at,
    },
    null,
  )!;
  await using screen = await render(
    <ThreadDetailsContext usage={usage} environmentId={environmentId} threadId={threadId} />,
  );
  expect(state.calls).toEqual([]);
  const row = screen.getByRole("button", { name: /^Context:/ });
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => state.calls.find((call) => call.command === "read")?.value)
    .toEqual({ environmentId, input: { threadId } });
  await expect.element(screen.getByText("Context breakdown")).toBeVisible();
  await expect.element(screen.getByText("Kept the important work.")).toBeVisible();
  await expect.element(screen.getByText("Handoff summary text")).toBeVisible();
  await expect.element(screen.getByText(/turn_item/)).toBeVisible();
  await expect.element(screen.getByText("Cache read")).toBeVisible();

  const input = screen.getByRole("textbox");
  await input.fill(" focus on tests ");
  await screen.getByRole("button", { name: "Run /compact" }).click();
  await expect
    .poll(() => state.calls.find((call) => call.command === "control")?.value)
    .toMatchObject({
      environmentId,
      input: { threadId, action: "compact", instruction: "focus on tests" },
    });
  await screen.getByRole("button", { name: "Run /clear" }).click();
  await expect.poll(() => state.calls.filter((call) => call.command === "control").length).toBe(2);
});
