// 职责：守住不可逆操作分类的召回：常见命令拼写与 camelCase MCP 工具名都必须命中。
// 边界：纯字符串测试，不执行命令、不访问网络。
// 不变量：强推/删远端分支/发布/删数据/对外消息在同一模式下恒被识别为不可逆。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { classifyIrreversibleOperation, toolNameWords } from "./irreversible.ts";

const kindOf = (toolName: string, input: unknown = {}) =>
  classifyIrreversibleOperation({ toolName, input })?.kind;

describe("command spellings", () => {
  it("classifies force-pushes whose flags follow git options or a short flag cluster", () => {
    for (const command of [
      "git -C repo push --force origin main",
      "git -c core.sshCommand=ssh push --force origin main",
      "git push -fu origin main",
      "git push --force-with-lease origin main",
      "git push origin +main",
      "git push origin :main",
      "git push --mirror origin",
      "git push --prune origin",
      "git push \\\n  --force origin main",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("force-push");
    }
  });

  it("does not classify a plain push or unrelated option clusters", () => {
    for (const command of [
      "git push origin main",
      "git push -u origin main",
      "git status --porcelain",
    ]) {
      expect(kindOf("bash", { command }), command).toBeUndefined();
    }
  });

  it("classifies the common release publishers", () => {
    for (const command of ["cargo publish", "gem push pkg.gem", "poetry publish"]) {
      expect(kindOf("bash", { command }), command).toBe("deploy");
    }
  });
});

describe("camelCase and separator tool names", () => {
  it("classifies camelCase MCP names the same as snake_case ones", () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["mcp__slack__postMessage", "external-message"],
      ["mcp__slack__sendMessage", "external-message"],
      ["mcp__github__createComment", "external-message"],
      ["mcp__vercel__deployProject", "deploy"],
      ["mcp__db__deleteRow", "delete-data"],
      ["mcp__repo__forcePush", "force-push"],
      ["mcp__repo__resetHard", "force-push"],
    ];
    for (const [toolName, kind] of pairs) {
      expect(kindOf(toolName), toolName).toBe(kind);
      expect(kindOf(toolName.replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase())).toBe(kind);
    }
  });

  it("does not match a keyword that only appears inside a longer word", () => {
    for (const toolName of ["mcp__slack__sender", "mcp__ui__postpone", "mcp__file__read"]) {
      expect(kindOf(toolName), toolName).toBeUndefined();
    }
  });

  it("splits arbitrary names without throwing", () => {
    fc.assert(
      fc.property(fc.string(), (name) => {
        expect(() => toolNameWords(name)).not.toThrow();
      }),
    );
  });
});
