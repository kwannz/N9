// 职责：验证线程头部 ProcessIndicator 在空闲线程也提供流程菜单并启动选定 playbook。
// 边界：组件浏览器测试，替身隔离 query/server/command 原子接缝，不发真实 RPC。
// 不变量：workflows 开启且无运行记录时仍显示下拉箭头，列出 8 条流程命令。

import {
  EnvironmentId,
  ThreadId,
  type WorkflowRun,
  type WorkflowRunsSnapshot,
} from "@n9tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { PROCESS_COMMAND_ENTRIES } from "./processCommand";
import { ProcessIndicator } from "./ProcessIndicator";

const environmentId = EnvironmentId.make("laptop");
const threadId = ThreadId.make("thread-1");
const allowed = Atom.make(true);
const denied = Atom.make(false);

const state = vi.hoisted(() => ({
  liveRequest: { query: "workflows-live" },
  aboutRequest: { query: "workflows-about" },
  liveSnapshot: { workflows: [], runs: [], questions: [] } as WorkflowRunsSnapshot,
  about: { runs: [] as ReadonlyArray<WorkflowRun> },
  enabled: true,
  canStart: true,
  canCancel: true,
  canUpdate: true,
  config: null as unknown,
  commands: [] as Array<{ readonly command: string; readonly input: unknown }>,
}));

// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片验证 ProcessIndicator 在 server/query/command 原子接缝下的空闲菜单与启动动作，故用最小替身隔离运行时。
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.liveRequest) as never,
      workflowRunsAbout: (() => state.aboutRequest) as never,
      configValueAtom: (() => state.config) as never,
      startWorkflow: {
        __tag: "start",
        permissionAtom: () => (state.canStart ? allowed : denied),
      } as never,
      cancelWorkflowRun: {
        __tag: "cancel",
        permissionAtom: () => (state.canCancel ? allowed : denied),
      } as never,
      updateSettings: {
        __tag: "update",
        permissionAtom: () => (state.canUpdate ? allowed : denied),
      } as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const answered = (data: unknown) => ({
      data,
      error: null,
      isPending: false,
      refresh: vi.fn(),
    });
    if (request === state.liveRequest) return answered(state.liveSnapshot);
    if (request === state.aboutRequest) return answered(state.about);
    return answered(null);
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __tag?: string }) =>
    async (value: { readonly input: unknown }) => {
      state.commands.push({ command: command.__tag ?? "unknown", input: value.input });
      return AsyncResult.success(undefined);
    }) as never,
}));
vi.mock(import("../workflows/useWorkflowEnvironmentIds"), async (original) => ({
  ...(await original()),
  useWorkflowEnvironmentIds: (() => (state.enabled ? [environmentId] : [])) as never,
}));

function setup() {
  state.liveSnapshot = { workflows: [], runs: [], questions: [] };
  state.about = { runs: [] };
  state.enabled = true;
  state.canStart = true;
  state.canCancel = true;
  state.canUpdate = true;
  state.config = Atom.make({
    settings: {
      workflowsEnabled: true,
      processModeDefault: false,
      processModeByThread: {},
    },
  }).pipe(Atom.keepAlive);
  state.commands = [];
}

describe("ProcessIndicator", () => {
  it("offers all eight processes on an idle thread and starts the picked one", async () => {
    setup();
    await using screen = await render(
      <ProcessIndicator environmentId={environmentId} threadId={threadId} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Process" }));
    for (const entry of PROCESS_COMMAND_ENTRIES) {
      await expect.element(page.getByRole("menuitem", { name: entry.command })).toBeVisible();
    }
    await page.getByRole("menuitem", { name: "/greenfield" }).click();
    await vi.waitFor(() =>
      expect(state.commands).toEqual([
        {
          command: "start",
          input: {
            workflow: "process-greenfield",
            payload: { thread: { threadId } },
            idempotencyKey: expect.any(String),
          },
        },
      ]),
    );
  });

  it("hides the menu while workflows are off for the environment", async () => {
    setup();
    state.enabled = false;
    await using screen = await render(
      <ProcessIndicator environmentId={environmentId} threadId={threadId} />,
    );
    expect(screen.container.querySelector("button")).toBeNull();
  });
});
