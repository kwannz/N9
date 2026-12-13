// 职责：守住扩展重载后的审批兜底：权限扩展本轮未加载时，基础扩展必须重新接管审批。
// 边界：用假的 ExtensionApi 回放工厂执行顺序，不启动 Pi、不连 MCP。
// 不变量：上一代 runner 留下的“权限扩展已激活”标记不得让新一代码基础扩展跳过审批。

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// typebox 与 Pi 本身都由用户的 Pi 安装提供，测试里只替换被同步调用的极小表面。
// oxlint-disable-next-line t4code/no-mock-soup-in-tests -- These packages only exist inside a user's Pi install.
vi.mock("typebox", () => ({ Type: { Object: () => ({}) } }));
// oxlint-disable-next-line t4code/no-mock-soup-in-tests -- Same: the extension's Pi import is runtime-only.
vi.mock("@earendil-works/pi-coding-agent", () => ({
  stripFrontmatter: (text: string) => ({ body: text, frontmatter: {} }),
}));

import {
  PI_T4_PREPARED_COMPACTION_COMMAND,
  T4_PERMISSIONS_ACTIVE_GLOBAL,
  T4_PREPARED_COMPACTION_USED_GLOBAL,
} from "./constants.ts";
import t4McpExtension from "./index.ts";

const signal = globalThis as Record<string, unknown>;

type ExtensionApi = Parameters<typeof t4McpExtension>[0];
type Handler = (event: never, ctx: never) => unknown;

interface ConfirmCall {
  readonly title: string;
  readonly detail: string;
}

function makeApi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, (args: string) => unknown>();
  const api = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
    },
    registerCommand: (name: string, options: { readonly handler: (args: string) => unknown }) => {
      commands.set(name, options.handler);
    },
    getCommands: () => [],
    getAllTools: () => [],
  } as unknown as ExtensionApi;
  return { api, handlers, commands };
}

function makeContext(confirmCalls: Array<ConfirmCall>) {
  return {
    cwd: "/repo",
    signal: new AbortController().signal,
    ui: {
      confirm: async (title: string, detail: string) => {
        confirmCalls.push({ title, detail });
        return false;
      },
      notify: () => {},
      setStatus: () => {},
    },
  } as never;
}

async function dispatchToolCall(
  handlers: Map<string, Handler>,
  toolName: string,
  input: unknown,
  confirmCalls: Array<ConfirmCall>,
) {
  const handler = handlers.get("tool_call");
  expect(handler).toBeDefined();
  return handler?.({ toolName, input } as never, makeContext(confirmCalls));
}

const savedEnv = {
  url: process.env.T4_MCP_URL,
  token: process.env.T4_MCP_BEARER_TOKEN,
  mode: process.env.T4_PI_RUNTIME_MODE,
};

beforeEach(() => {
  delete process.env.T4_MCP_URL;
  delete process.env.T4_MCP_BEARER_TOKEN;
  process.env.T4_PI_RUNTIME_MODE = "approval-required";
  delete signal[T4_PERMISSIONS_ACTIVE_GLOBAL];
  delete signal[T4_PREPARED_COMPACTION_USED_GLOBAL];
});

afterEach(() => {
  delete signal[T4_PERMISSIONS_ACTIVE_GLOBAL];
  delete signal[T4_PREPARED_COMPACTION_USED_GLOBAL];
  for (const [name, value] of [
    ["T4_MCP_URL", savedEnv.url],
    ["T4_MCP_BEARER_TOKEN", savedEnv.token],
    ["T4_PI_RUNTIME_MODE", savedEnv.mode],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("prepared compaction hand-off", () => {
  const prepared = {
    sessionFile: "/tmp/t4-session.jsonl",
    model: "t4-harness/deepseek-flash",
    leafId: "e2",
    summary: "## Goal\nkeep it short",
    firstKeptEntryId: "e0",
    tokensBefore: 100,
    estimatedTokensAfter: 10,
  };
  const event = {
    branchEntries: [{ id: "e0", type: "message" }, { id: "e1" }, { id: "e2" }],
    preparation: { tokensBefore: 120, settings: { reserveTokens: 10 } },
  };
  const ctx = {
    model: { provider: "t4-harness", id: "deepseek-flash", contextWindow: 1_000 },
    sessionManager: { getSessionFile: () => prepared.sessionFile },
  };
  const encoded = Buffer.from(JSON.stringify(prepared), "utf8").toString("base64");

  it("marks the emit as used only when the prepared copy fits", async () => {
    const { api, handlers, commands } = makeApi();
    await t4McpExtension(api);
    await commands.get(PI_T4_PREPARED_COMPACTION_COMMAND)!(encoded);

    const result = await handlers.get("session_before_compact")!(event as never, ctx as never);
    expect(result).toMatchObject({ compaction: { summary: prepared.summary } });
    expect(signal[T4_PREPARED_COMPACTION_USED_GLOBAL]).toBe(true);
  });

  it("clears the mark on every emit that cannot use the prepared copy", async () => {
    const { api, handlers, commands } = makeApi();
    await t4McpExtension(api);
    await commands.get(PI_T4_PREPARED_COMPACTION_COMMAND)!(encoded);
    signal[T4_PREPARED_COMPACTION_USED_GLOBAL] = true;

    const otherModel = { ...ctx, model: { ...ctx.model, id: "deepseek-v4-pro" } };
    expect(
      await handlers.get("session_before_compact")!(event as never, otherModel as never),
    ).toBeUndefined();
    expect(signal[T4_PREPARED_COMPACTION_USED_GLOBAL]).toBe(false);
  });
});

describe("base extension approval fallback across reloads", () => {
  it("skips its own prompt only after this runner's permissions extension registered", async () => {
    const { api, handlers } = makeApi();
    await t4McpExtension(api);
    // The harness permissions extension registers after this factory and sets the marker.
    signal[T4_PERMISSIONS_ACTIVE_GLOBAL] = true;

    const confirmCalls: Array<ConfirmCall> = [];
    expect(
      await dispatchToolCall(handlers, "bash", { command: "git status" }, confirmCalls),
    ).toBeUndefined();
    expect(confirmCalls).toHaveLength(0);
  });

  it("approves again when a reload cannot load the permissions extension", async () => {
    const first = makeApi();
    await t4McpExtension(first.api);
    signal[T4_PERMISSIONS_ACTIVE_GLOBAL] = true;
    // Pi isolates the failing extensions bundle and rebuilds the runner from the rest.
    const reloaded = makeApi();
    await t4McpExtension(reloaded.api);

    const confirmCalls: Array<ConfirmCall> = [];
    const result = await dispatchToolCall(
      reloaded.handlers,
      "bash",
      { command: "git status" },
      confirmCalls,
    );
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]!.title).toBe("Allow bash?");
    expect(result).toEqual({ block: true, reason: "bash was declined in T4." });
  });
});
