// 职责：守住基础扩展的审批与预制压缩交接。
// 边界：用假的 ExtensionApi 回放工厂执行顺序，不启动 Pi、不连 MCP。
// 不变量：非只读工具在 full-access 之外必须先得到批准；预制压缩只用于同一会话与模型。

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// typebox 与 Pi 本身都由用户的 Pi 安装提供，测试里只替换被同步调用的极小表面。
// oxlint-disable-next-line n9code/no-mock-soup-in-tests -- These packages only exist inside a user's Pi install.
vi.mock("typebox", () => ({ Type: { Object: () => ({}) } }));
// oxlint-disable-next-line n9code/no-mock-soup-in-tests -- Same: the extension's Pi import is runtime-only.
vi.mock("@earendil-works/pi-coding-agent", () => ({
  stripFrontmatter: (text: string) => ({ body: text, frontmatter: {} }),
}));

import { PI_N9_PREPARED_COMPACTION_COMMAND } from "./constants.ts";
import n9McpExtension from "./index.ts";

type ExtensionApi = Parameters<typeof n9McpExtension>[0];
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
  url: process.env.N9_MCP_URL,
  token: process.env.N9_MCP_BEARER_TOKEN,
  mode: process.env.N9_PI_RUNTIME_MODE,
};

beforeEach(() => {
  delete process.env.N9_MCP_URL;
  delete process.env.N9_MCP_BEARER_TOKEN;
  process.env.N9_PI_RUNTIME_MODE = "approval-required";
});

afterEach(() => {
  for (const [name, value] of [
    ["N9_MCP_URL", savedEnv.url],
    ["N9_MCP_BEARER_TOKEN", savedEnv.token],
    ["N9_PI_RUNTIME_MODE", savedEnv.mode],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("prepared compaction hand-off", () => {
  it("hands over the prepared copy only while the session still runs its model", async () => {
    const prepared = {
      sessionFile: "/tmp/n9-session.jsonl",
      model: "deepseek/deepseek-flash",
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
      model: { provider: "deepseek", id: "deepseek-flash", contextWindow: 1_000 },
      sessionManager: { getSessionFile: () => prepared.sessionFile },
    };
    const { api, handlers, commands } = makeApi();
    await n9McpExtension(api);
    await commands.get(PI_N9_PREPARED_COMPACTION_COMMAND)!(
      Buffer.from(JSON.stringify(prepared), "utf8").toString("base64"),
    );
    const beforeCompact = handlers.get("session_before_compact")!;

    const otherModel = { ...ctx, model: { ...ctx.model, id: "deepseek-v4-pro" } };
    expect(await beforeCompact(event as never, otherModel as never)).toBeUndefined();
    expect(await beforeCompact(event as never, ctx as never)).toMatchObject({
      compaction: { summary: prepared.summary },
    });
  });
});

describe("base extension approvals", () => {
  it("asks before a shell command and blocks a declined one", async () => {
    const { api, handlers } = makeApi();
    await n9McpExtension(api);

    const confirmCalls: Array<ConfirmCall> = [];
    const result = await dispatchToolCall(
      handlers,
      "bash",
      { command: "git status" },
      confirmCalls,
    );
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]!.title).toBe("Allow bash? [n9:full-access-skips]");
    expect(result).toEqual({ block: true, reason: "bash was declined in N9." });
  });
});
