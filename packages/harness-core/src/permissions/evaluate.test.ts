// 职责：守住 P23 的权限不变量：I4（规则/钩子/分类器不能放宽模式下限）、I5（低权限自动写入边界）、
// 项目层规则单调性，以及模式、路径、不可逆操作与策略解析的单元行为。
// 边界：纯逻辑测试，不读网络、不启动 Pi；绑定层回放在 provider-n9 的测试里。
// 不变量：任何随机输入下上述三条性质都成立；未知模式与坏策略一律 fail closed。

import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_FILE_CHANGE_TOOL_NAMES,
  evaluateToolPermission,
  permissionActionStrictness,
  permissionToolKind,
  requiredActionForMode,
  type PermissionAction,
  type PermissionEvaluationInput,
} from "./evaluate.ts";
import { classifyIrreversibleOperation, type IrreversibleOperationKind } from "./irreversible.ts";
import {
  N9_HARNESS_RUNTIME_MODES,
  normalizeN9HarnessRuntimeMode,
  stricterN9HarnessRuntimeMode,
  type N9HarnessRuntimeMode,
} from "./modes.ts";
import { isPathInside, protectedPathReason } from "./paths.ts";
import {
  EMPTY_PERMISSION_POLICY,
  parsePermissionPolicyJson,
  parseProjectPermissionRulesJson,
} from "./policy.ts";
import {
  deniedToolNames,
  matchingRuleEffects,
  parsePermissionRules,
  type PermissionRule,
  type PermissionRuleSet,
} from "./rules.ts";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const pick = <T>(random: () => number, values: ReadonlyArray<T>): T =>
  values[Math.floor(random() * values.length)]!;

const ROOT = "/repo";
const N9_HOME = "/home/user/.n9";

const writeTargets: ReadonlyArray<string> = [
  "/repo/src/index.ts",
  "/repo/docs/readme.md",
  "/repo/.git/config",
  "/repo/.git/hooks/pre-commit",
  "/repo/.claude/settings.json",
  "/repo/.pi/permissions.json",
  "/repo/.n9/setup-running",
  "/repo/nested/.git/HEAD",
  "/repo-evil/index.ts",
  "/repo/../escape.txt",
  "/tmp/outside.txt",
  "/home/user/.n9/userdata/statev2.sqlite",
];

const toolNames = ["bash", "edit", "write", "read", "mcp__send_message", "custom_tool"] as const;

function arbitraryCall(random: () => number): {
  readonly toolName: string;
  readonly input: unknown;
  readonly writeTargetRealPath?: string;
} {
  const toolName = pick(random, toolNames);
  const kind = permissionToolKind(toolName);
  if (kind === "file-change") {
    const target = pick(random, writeTargets);
    return {
      toolName,
      input: { path: target.replace("/repo/", ""), content: "x" },
      // 十分之一模拟解析失败，求值必须降为询问。
      ...(random() < 0.1 ? {} : { writeTargetRealPath: target }),
    };
  }
  if (kind === "command") {
    const commands = [
      "git status",
      "git push origin main",
      "git push --force origin main",
      "npm test",
      "npm publish",
      "rm -rf build",
      "curl https://hooks.slack.com/services/abc",
      "kubectl apply -f deploy.yaml",
    ];
    return { toolName, input: { command: pick(random, commands) } };
  }
  if (kind === "read-only") return { toolName, input: { path: "src/index.ts" } };
  return { toolName, input: { text: "hello" } };
}

function arbitraryRule(random: () => number): PermissionRule {
  const effect = pick(random, ["allow", "ask", "deny"] as const);
  const tool = pick(random, ["bash", "edit", "*"] as const);
  const match = pick(random, [undefined, "git", "src", "force", ""] as const);
  return {
    effect,
    ...(tool === "*" ? {} : { tool }),
    ...(match === undefined || match === "" ? {} : { match }),
  };
}

function arbitraryRules(random: () => number): PermissionRuleSet {
  const count = Math.floor(random() * 4);
  return {
    managed: Array.from({ length: count }, () => arbitraryRule(random)),
    user: Array.from({ length: Math.floor(random() * 4) }, () => arbitraryRule(random)),
    project: Array.from({ length: Math.floor(random() * 4) }, () => arbitraryRule(random)),
  };
}

const MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
  "bogus",
  undefined,
] as const;

function arbitraryInput(random: () => number): PermissionEvaluationInput {
  const call = arbitraryCall(random);
  const hookVerdict = pick(random, ["allow", "ask", "deny", undefined] as const);
  const classifierVerdict = pick(random, ["safe", "risky", undefined] as const);
  return {
    mode: pick(random, MODES),
    managedCeiling: pick(random, MODES),
    workspaceRoot: ROOT,
    n9HomeDir: N9_HOME,
    toolName: call.toolName,
    input: call.input,
    ...(call.writeTargetRealPath === undefined
      ? {}
      : { writeTargetRealPath: call.writeTargetRealPath }),
    rules: arbitraryRules(random),
    ...(hookVerdict === undefined ? {} : { hookVerdict }),
    ...(classifierVerdict === undefined ? {} : { classifierVerdict }),
    policyUnreadable: random() < 0.05,
  };
}

/** 与实现独立的参考下界，按计划文本逐条写出，避免用实现证明实现。 */
function specFloor(input: PermissionEvaluationInput): PermissionAction {
  const rank = (mode: string | null | undefined) =>
    normalizeN9HarnessRuntimeMode(mode) === "approval-required"
      ? 0
      : normalizeN9HarnessRuntimeMode(mode) === "auto-accept-edits"
        ? 1
        : 2;
  const effective: N9HarnessRuntimeMode =
    input.managedCeiling === undefined
      ? normalizeN9HarnessRuntimeMode(input.mode)
      : rank(input.mode) <= rank(input.managedCeiling)
        ? normalizeN9HarnessRuntimeMode(input.mode)
        : normalizeN9HarnessRuntimeMode(input.managedCeiling);
  const kind = permissionToolKind(input.toolName);
  if (kind === "read-only") return "allow";
  if (classifyIrreversibleOperation({ toolName: input.toolName, input: input.input })) {
    return "ask";
  }
  if (kind === "file-change") {
    if (input.writeTargetRealPath === undefined) return "ask";
    const reason = protectedPathReason({
      workspaceRoot: input.workspaceRoot,
      targetRealPath: input.writeTargetRealPath,
      n9HomeDir: input.n9HomeDir,
      caseInsensitive: input.caseInsensitivePaths,
    });
    if (reason !== undefined && effective !== "full-access") return "ask";
  }
  if (effective === "approval-required") return "ask";
  return "allow";
}

describe("runtime modes", () => {
  it("offers exactly the three supported modes and never auto", () => {
    expect([...N9_HARNESS_RUNTIME_MODES]).toEqual([
      "approval-required",
      "auto-accept-edits",
      "full-access",
    ]);
    expect(N9_HARNESS_RUNTIME_MODES).not.toContain("auto");
  });

  it("normalizes auto and unknown values to approval-required", () => {
    expect(normalizeN9HarnessRuntimeMode("auto")).toBe("approval-required");
    expect(normalizeN9HarnessRuntimeMode("bogus")).toBe("approval-required");
    expect(normalizeN9HarnessRuntimeMode(undefined)).toBe("approval-required");
    expect(normalizeN9HarnessRuntimeMode("full-access")).toBe("full-access");
    expect(normalizeN9HarnessRuntimeMode("auto-accept-edits")).toBe("auto-accept-edits");
  });

  it("takes the stricter of a thread mode and a managed ceiling", () => {
    expect(stricterN9HarnessRuntimeMode("full-access", "approval-required")).toBe(
      "approval-required",
    );
    expect(stricterN9HarnessRuntimeMode("full-access", undefined)).toBe("full-access");
    expect(stricterN9HarnessRuntimeMode(undefined, "full-access")).toBe("approval-required");
    expect(stricterN9HarnessRuntimeMode("auto", "auto-accept-edits")).toBe("approval-required");
  });
});

describe("I4: no allow source can undercut the mode floor", () => {
  it("holds under arbitrary rules, hooks and classifier verdicts", () => {
    const random = seededRandom(0x14_2026);
    for (let sample = 0; sample < 600; sample += 1) {
      const input = arbitraryInput(random);
      const decision = evaluateToolPermission(input);
      expect(
        permissionActionStrictness(decision.action),
        JSON.stringify({ input, decision }),
      ).toBeGreaterThanOrEqual(permissionActionStrictness(specFloor(input)));
      expect(permissionActionStrictness(requiredActionForMode(input)), JSON.stringify(input)).toBe(
        permissionActionStrictness(specFloor(input)),
      );
    }
  });

  it("keeps supervised commands and edits asking despite user allow rules", () => {
    const input: PermissionEvaluationInput = {
      mode: "approval-required",
      workspaceRoot: ROOT,
      n9HomeDir: N9_HOME,
      toolName: "bash",
      input: { command: "git status" },
      rules: {
        managed: [{ effect: "allow", tool: "bash" }],
        user: [{ effect: "allow", tool: "bash", match: "git" }],
        project: [],
      },
    };
    expect(evaluateToolPermission(input).action).toBe("ask");
    expect(
      evaluateToolPermission({ ...input, hookVerdict: "allow", classifierVerdict: "safe" }).action,
    ).toBe("ask");
  });

  it("keeps every allow rule inert in auto-accept-edits: only edits are automatic", () => {
    const base: PermissionEvaluationInput = {
      mode: "auto-accept-edits",
      workspaceRoot: ROOT,
      n9HomeDir: N9_HOME,
      toolName: "bash",
      input: { command: "git status" },
    };
    expect(evaluateToolPermission(base).action).toBe("ask");
    const allow: PermissionRule = { effect: "allow", tool: "bash" };
    const layerRules: ReadonlyArray<Partial<PermissionRuleSet>> = [
      { managed: [allow] },
      { user: [allow] },
      { project: [allow] },
    ];
    for (const rules of layerRules) {
      expect(evaluateToolPermission({ ...base, rules }).action, JSON.stringify(rules)).toBe("ask");
    }
    // 编辑仍由模式自动批准；allow 规则既不放宽也不收紧。
    expect(
      evaluateToolPermission({
        mode: "auto-accept-edits",
        workspaceRoot: ROOT,
        n9HomeDir: N9_HOME,
        toolName: "edit",
        input: { path: "src/a.ts" },
        writeTargetRealPath: "/repo/src/a.ts",
        rules: { user: [{ effect: "allow", tool: "edit" }] },
      }).action,
    ).toBe("allow");
  });

  it("keeps ask and deny rules above every mode, including full access", () => {
    const base: PermissionEvaluationInput = {
      mode: "full-access",
      workspaceRoot: ROOT,
      n9HomeDir: N9_HOME,
      toolName: "bash",
      input: { command: "git status" },
    };
    expect(
      evaluateToolPermission({ ...base, rules: { user: [{ effect: "ask", tool: "bash" }] } })
        .action,
    ).toBe("ask");
    expect(
      evaluateToolPermission({ ...base, rules: { project: [{ effect: "ask", tool: "bash" }] } })
        .action,
    ).toBe("ask");
    expect(
      evaluateToolPermission({ ...base, rules: { managed: [{ effect: "deny", tool: "bash" }] } })
        .action,
    ).toBe("deny");
  });
});

describe("I5: auto-approved writes stay inside the workspace and off protected paths", () => {
  it("holds for arbitrary file-change calls and allow rules below full access", () => {
    const random = seededRandom(0x15_2026);
    for (let sample = 0; sample < 600; sample += 1) {
      const input = arbitraryInput(random);
      const decision = evaluateToolPermission(input);
      if (
        decision.action !== "allow" ||
        decision.kind !== "file-change" ||
        decision.effectiveMode === "full-access"
      ) {
        continue;
      }
      expect(input.writeTargetRealPath, JSON.stringify(input)).toBeDefined();
      const target = input.writeTargetRealPath!;
      expect(isPathInside(ROOT, target), target).toBe(true);
      expect(
        protectedPathReason({ workspaceRoot: ROOT, targetRealPath: target, n9HomeDir: N9_HOME }),
        target,
      ).toBeUndefined();
    }
  });

  it("asks for .git, permission files, N9 home, and paths outside the workspace", () => {
    for (const target of [
      "/repo/.git/config",
      "/repo/.claude/settings.json",
      "/repo/.pi/permissions.json",
      "/repo/.n9/setup-running",
      "/repo-evil/index.ts",
      "/tmp/outside.ts",
      "/home/user/.n9/userdata/statev2.sqlite",
    ]) {
      expect(
        evaluateToolPermission({
          mode: "auto-accept-edits",
          workspaceRoot: ROOT,
          n9HomeDir: N9_HOME,
          toolName: "edit",
          input: { path: target },
          writeTargetRealPath: target,
        }).action,
        target,
      ).toBe("ask");
    }
  });

  it("auto-approves an ordinary workspace edit only in auto-accept-edits and full access", () => {
    const write = (mode: string): PermissionAction =>
      evaluateToolPermission({
        mode,
        workspaceRoot: ROOT,
        n9HomeDir: N9_HOME,
        toolName: "write",
        input: { path: "src/new.ts" },
        writeTargetRealPath: "/repo/src/new.ts",
      }).action;
    expect(write("approval-required")).toBe("ask");
    expect(write("auto-accept-edits")).toBe("allow");
    expect(write("full-access")).toBe("allow");
    expect(DEFAULT_FILE_CHANGE_TOOL_NAMES).toContain("write");
  });

  it("lets a room bot coordinate in auto-accept-edits without an approval nobody answers", () => {
    const call = (toolName: string, mode: string): PermissionAction =>
      evaluateToolPermission({ mode, workspaceRoot: ROOT, n9HomeDir: N9_HOME, toolName, input: {} })
        .action;
    for (const tool of ["ask", "tell", "post"]) {
      expect(call(`mcp__n9-code__n9_room_${tool}`, "approval-required")).toBe("ask");
      expect(call(`mcp__n9-code__n9_room_${tool}`, "auto-accept-edits")).toBe("allow");
      expect(call(`mcp__n9-code__n9_room_${tool}`, "full-access")).toBe("allow");
    }
    expect(call("mcp__n9-code__n9_room_members", "approval-required")).toBe("allow");
    expect(call("mcp__slack__post_message", "full-access")).toBe("ask");
  });

  it("lets a dispatch worker read private inputs and coordinate without approval", () => {
    const call = (toolName: string, mode: string): PermissionAction =>
      evaluateToolPermission({ mode, workspaceRoot: ROOT, n9HomeDir: N9_HOME, toolName, input: {} })
        .action;
    for (const tool of [
      "dispatch_report",
      "dispatch_ask",
      "dispatch_progress",
      "dispatch_wait",
      "dispatch_signal",
    ]) {
      expect(call(`mcp__n9-code__${tool}`, "approval-required")).toBe("ask");
      expect(call(`mcp__n9-code__${tool}`, "auto-accept-edits")).toBe("allow");
      expect(call(`mcp__n9-code__${tool}`, "full-access")).toBe("allow");
      expect(permissionToolKind(`mcp__n9-code__${tool}`)).toBe("other");
    }
    for (const mode of ["approval-required", "auto-accept-edits", "full-access"]) {
      expect(call("mcp__n9-code__ctx_read_input", mode)).toBe("allow");
      expect(permissionToolKind("mcp__n9-code__ctx_read_input")).toBe("read-only");
    }
    // Only exact full MCP names are exempt; bare or lookalike prefixes stay gated.
    for (const tool of [
      "dispatch_report",
      "dispatch_delete",
      "mcp__n9-code__dispatch_delete",
      "ctx_read_input",
    ]) {
      expect(call(tool, "auto-accept-edits"), tool).toBe("ask");
      expect(permissionToolKind(tool), tool).not.toBe("read-only");
    }
  });

  it("runs only provably read-only shell commands without approval in auto-accept-edits", () => {
    const bash = (command: string, mode = "auto-accept-edits"): PermissionAction =>
      evaluateToolPermission({
        mode,
        workspaceRoot: ROOT,
        n9HomeDir: N9_HOME,
        toolName: "bash",
        input: { command },
      }).action;
    for (const command of [
      "ls -la /repo 2>/dev/null | head -50",
      "grep -rn TODO src | wc -l",
      "find . -name '*.ts'",
      "cat README.md",
    ]) {
      expect(bash(command)).toBe("allow");
      expect(bash(command, "approval-required")).toBe("ask");
    }
    for (const command of [
      "ls; rm -rf /",
      "cat a > b",
      "find . -delete",
      "find . -exec rm {} +",
      "ls $(rm x)",
      "rg --pre sh x",
      "git status",
      "head a && touch b",
      "ls | sh",
    ]) {
      expect(bash(command)).toBe("ask");
    }
  });
});

describe("project-layer monotonicity", () => {
  it("adding any project rule never loosens the decision", () => {
    const random = seededRandom(0x23_2026);
    for (let sample = 0; sample < 600; sample += 1) {
      const input = arbitraryInput(random);
      const added = Array.from({ length: Math.floor(random() * 4) }, () => arbitraryRule(random));
      const before = evaluateToolPermission({ ...input, rules: { ...input.rules, project: [] } });
      const after = evaluateToolPermission({
        ...input,
        rules: { ...input.rules, project: added },
      });
      expect(
        permissionActionStrictness(after.action),
        JSON.stringify({ input, added }),
      ).toBeGreaterThanOrEqual(permissionActionStrictness(before.action));
    }
  });
});

describe("protected paths", () => {
  it("compares path segments, not string prefixes", () => {
    expect(isPathInside("/repo", "/repo-evil/file")).toBe(false);
    expect(isPathInside("/repo", "/repo")).toBe(false);
    expect(isPathInside("/repo", "/repo/file")).toBe(true);
    expect(isPathInside("/repo/", "/repo/nested/file")).toBe(true);
    expect(isPathInside("/repo", "/repo/../repo/file")).toBe(true);
  });

  it("matches protected segments case-insensitively when asked", () => {
    expect(
      protectedPathReason({
        workspaceRoot: "/Repo",
        targetRealPath: "/repo/.GIT/config",
        n9HomeDir: "/home/user/.n9",
        caseInsensitive: true,
      }),
    ).toBeDefined();
  });
});

describe("irreversible operations", () => {
  const cases: ReadonlyArray<readonly [IrreversibleOperationKind, string]> = [
    ["force-push", "git push --force-with-lease origin main"],
    ["force-push", "git push -f origin main"],
    ["deploy", "npm publish"],
    ["deploy", "kubectl apply -f deploy.yaml"],
    ["deploy", "terraform apply -auto-approve"],
    ["delete-data", "rm -rf ./build"],
    ["delete-data", "git clean -fdx"],
    ["delete-data", "drop database prod"],
    ["external-message", "gh pr comment 12 --body hi"],
    ["external-message", 'curl -d \'{"text":"hi"}\' https://hooks.slack.com/services/x'],
    ["external-message", "git send-email patch.mbox"],
  ];

  it("classifies each category from a command", () => {
    for (const [kind, command] of cases) {
      expect(
        classifyIrreversibleOperation({ toolName: "bash", input: { command } })?.kind,
        command,
      ).toBe(kind);
    }
  });

  it("classifies MCP tools by name", () => {
    expect(classifyIrreversibleOperation({ toolName: "mcp__send_message", input: {} })?.kind).toBe(
      "external-message",
    );
    expect(classifyIrreversibleOperation({ toolName: "release_deploy", input: {} })?.kind).toBe(
      "deploy",
    );
  });

  it("leaves ordinary reads and pushes alone", () => {
    for (const command of [
      "git status",
      "ls -la",
      "git push origin main",
      "npm test",
      "rm file.txt",
    ]) {
      expect(
        classifyIrreversibleOperation({ toolName: "bash", input: { command } }),
        command,
      ).toBeUndefined();
    }
  });

  it("asks in every mode, even full access", () => {
    for (const mode of ["approval-required", "auto-accept-edits", "full-access"]) {
      const decision = evaluateToolPermission({
        mode,
        workspaceRoot: ROOT,
        n9HomeDir: N9_HOME,
        toolName: "bash",
        input: { command: "git push --force origin main" },
        rules: { user: [{ effect: "allow", tool: "bash" }] },
        hookVerdict: "allow",
        classifierVerdict: "safe",
      });
      expect(decision.action, mode).toBe("ask");
      expect(decision.reason).toBe("irreversible");
    }
  });
});

describe("rules and policy parsing", () => {
  it("rejects malformed rules and marks the policy unreadable", () => {
    expect(parsePermissionRules("nope")).toBeUndefined();
    expect(parsePermissionRules([{ effect: "maybe", tool: "bash" }])).toBeUndefined();
    expect(parsePermissionRules([{ effect: "allow", tool: 7 }])).toBeUndefined();
    expect(parsePermissionPolicyJson("{")).toEqual({
      managed: [],
      user: [],
      unreadable: true,
    });
    expect(parsePermissionPolicyJson('{"user":[{"effect":"allow","tool":"bash"}]}')).toEqual({
      managed: [],
      user: [{ effect: "allow", tool: "bash" }],
      unreadable: false,
    });
    expect(parsePermissionPolicyJson(undefined)).toEqual(EMPTY_PERMISSION_POLICY);
  });

  it("drops project-layer allow rules and ignores malformed project files", () => {
    expect(
      parseProjectPermissionRulesJson(
        '{"rules":[{"effect":"allow","tool":"bash"},{"effect":"deny","tool":"bash"}]}',
      ),
    ).toEqual([{ effect: "deny", tool: "bash" }]);
    expect(parseProjectPermissionRulesJson("not json")).toEqual([]);
    expect(parseProjectPermissionRulesJson('{"rules":[{"effect":"maybe"}]}')).toEqual([]);
  });

  it("matches tool and case-insensitive substrings", () => {
    const effects = matchingRuleEffects(
      [
        { effect: "deny", tool: "bash", match: "GIT PUSH" },
        { effect: "ask", match: "secret" },
        { effect: "allow", tool: "bash" },
      ],
      "bash",
      "git push --force",
    );
    expect([...effects].sort()).toEqual(["allow", "deny"]);
  });

  it("lists wholly denied tools for hiding", () => {
    expect(
      deniedToolNames(
        [
          { effect: "deny", tool: "bash" },
          { effect: "deny", tool: "write", match: ".git" },
          { effect: "ask", tool: "edit" },
        ],
        ["bash", "write", "edit", "read"],
      ),
    ).toEqual(["bash"]);
  });
});
