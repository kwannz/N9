// 职责：守住规则匹配的不变量：工具名与 match 文本都按不区分大小写匹配，整工具 deny 同样如此。
// 边界：纯数据测试；不读文件、不启动 Pi，策略解析与求值分别由 policy/evaluate 的测试覆盖。
// 不变量：任意大小写写法的同一条工具名规则，对同一调用产生同一组效果。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { deniedToolNames, matchingRuleEffects, type PermissionRule } from "./rules.ts";

const effects = (rules: ReadonlyArray<PermissionRule>, toolName: string, callText = "") =>
  [...matchingRuleEffects(rules, toolName, callText)].sort();

describe("case-insensitive rule matching", () => {
  it("matches a capitalized tool name against Pi's lowercase tool names", () => {
    expect(effects([{ effect: "deny", tool: "Bash" }], "bash")).toEqual(["deny"]);
    expect(effects([{ effect: "ask", tool: "Edit" }], "edit")).toEqual(["ask"]);
    expect(effects([{ effect: "deny", tool: "BASH" }], "Bash")).toEqual(["deny"]);
  });

  it("keeps the wildcard and match-text semantics", () => {
    expect(effects([{ effect: "deny", tool: "*" }], "write")).toEqual(["deny"]);
    expect(effects([{ effect: "ask", tool: "bash", match: "PUSH" }], "bash", "git push")).toEqual([
      "ask",
    ]);
    expect(effects([{ effect: "ask", tool: "bash", match: "push" }], "bash", "git status")).toEqual(
      [],
    );
  });

  it("hides a tool when its whole-tool deny uses a different case", () => {
    expect(deniedToolNames([{ effect: "deny", tool: "Bash" }], ["bash", "edit"])).toEqual(["bash"]);
    expect(deniedToolNames([{ effect: "deny", tool: "*" }], ["bash", "edit"])).toEqual([
      "bash",
      "edit",
    ]);
  });

  it("produces the same effects for every casing of the tool name", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]*$/), (name) => {
        const rule: PermissionRule = { effect: "deny", tool: name };
        const variants = [name, name.toLowerCase(), name.toUpperCase()];
        const results = variants.map((variant) => matchingRuleEffects([rule], variant, "").size);
        expect(results).toEqual([1, 1, 1]);
      }),
    );
  });
});
