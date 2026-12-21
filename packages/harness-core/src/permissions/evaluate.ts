// 职责：一次工具调用的权限求值：模式硬上限、规则、受保护路径、不可逆操作与钩子/分类器结论。
// 边界：纯函数；输入里的写入路径必须已 realpath；不读文件、不询问用户。
// 不变量（I4）：任何 allow 规则、钩子 allow、分类器 safe 都不能让结果低于模式与托管上限的要求。
// 不变量（I5）：低于 Full access 时，file-change 的 allow 只可能落在工作区根内且非受保护路径。

import { classifyIrreversibleOperation, type IrreversibleOperation } from "./irreversible.ts";
import { stricterN9HarnessRuntimeMode, type N9HarnessRuntimeMode } from "./modes.ts";
import { protectedPathReason } from "./paths.ts";
import { isReadOnlyShellCommand } from "./readOnlyCommand.ts";
import { matchingRuleEffects, tighteningRules, type PermissionRuleSet } from "./rules.ts";

export type PermissionAction = "allow" | "ask" | "deny";

export type PermissionToolKind = "read-only" | "file-change" | "command" | "other";

export type PermissionDecisionReason =
  | "read-only"
  | "mode"
  | "rule-ask"
  | "rule-deny"
  | "protected-path"
  | "irreversible"
  | "write-target-unknown"
  | "hook"
  | "classifier"
  | "policy-unreadable";

const DEFAULT_READ_ONLY_TOOL_NAMES: ReadonlyArray<string> = [
  "read",
  "grep",
  "find",
  "ls",
  "glob",
  "tool_search",
  // N9 Harness's task list: it only echoes its arguments back.
  "todo_write",
];

/** N9's own room tools: they only reach the N9 server, which enforces membership and mode itself. */
const N9_ROOM_TOOL_PREFIX = "mcp__n9-code__n9_room_";
const N9_ROOM_READ_ONLY_TOOL_NAMES: ReadonlyArray<string> = [`${N9_ROOM_TOOL_PREFIX}members`];

const isN9RoomToolName = (toolName: string): boolean => toolName.startsWith(N9_ROOM_TOOL_PREFIX);

const N9_DISPATCH_TOOL_NAMES: ReadonlyArray<string> = [
  "mcp__n9-code__dispatch_report",
  "mcp__n9-code__dispatch_ask",
  "mcp__n9-code__dispatch_progress",
  "mcp__n9-code__dispatch_wait",
  "mcp__n9-code__dispatch_signal",
];
const N9_DISPATCH_READ_ONLY_TOOL_NAMES: ReadonlyArray<string> = ["mcp__n9-code__ctx_read_input"];
const isN9DispatchReadOnlyToolName = (toolName: string): boolean =>
  N9_DISPATCH_READ_ONLY_TOOL_NAMES.includes(toolName);
const isN9DispatchToolName = (toolName: string): boolean =>
  isN9DispatchReadOnlyToolName(toolName) || N9_DISPATCH_TOOL_NAMES.includes(toolName);

export const DEFAULT_FILE_CHANGE_TOOL_NAMES: ReadonlyArray<string> = ["edit", "write"];

const DEFAULT_COMMAND_TOOL_NAMES: ReadonlyArray<string> = [
  "bash",
  "sh",
  "shell",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "exec",
  "execute",
  "run",
  "run_command",
  "terminal",
];

export interface PermissionEvaluationInput {
  /** 线程的运行模式；`auto` 与未知值按 approval-required 处理。 */
  readonly mode: string | null | undefined;
  /** 托管策略上限；与线程模式取更严格者。 */
  readonly managedCeiling?: string | null | undefined;
  readonly workspaceRoot: string;
  readonly n9HomeDir: string;
  readonly toolName: string;
  readonly input: unknown;
  /** file-change 工具的写入目标真实路径；解析失败时省略，求值会降为询问。 */
  readonly writeTargetRealPath?: string | undefined;
  readonly readOnlyToolNames?: ReadonlyArray<string> | undefined;
  readonly fileChangeToolNames?: ReadonlyArray<string> | undefined;
  readonly commandToolNames?: ReadonlyArray<string> | undefined;
  readonly rules?: Partial<PermissionRuleSet> | undefined;
  readonly hookVerdict?: PermissionAction | undefined;
  readonly classifierVerdict?: "safe" | "risky" | undefined;
  readonly policyUnreadable?: boolean | undefined;
  readonly caseInsensitivePaths?: boolean | undefined;
}

export interface PermissionEvaluation {
  readonly action: PermissionAction;
  readonly reason: PermissionDecisionReason;
  readonly detail: string;
  readonly effectiveMode: N9HarnessRuntimeMode;
  readonly kind: PermissionToolKind;
  readonly irreversible?: IrreversibleOperation | undefined;
  readonly protectedReason?: string | undefined;
}

function includesName(
  names: ReadonlyArray<string> | undefined,
  fallback: ReadonlyArray<string>,
  name: string,
): boolean {
  return (names ?? fallback).includes(name);
}

export function permissionToolKind(
  toolName: string,
  input?: Pick<
    PermissionEvaluationInput,
    "readOnlyToolNames" | "fileChangeToolNames" | "commandToolNames"
  >,
): PermissionToolKind {
  if (
    includesName(input?.readOnlyToolNames, DEFAULT_READ_ONLY_TOOL_NAMES, toolName) ||
    N9_ROOM_READ_ONLY_TOOL_NAMES.includes(toolName) ||
    isN9DispatchReadOnlyToolName(toolName)
  ) {
    return "read-only";
  }
  if (includesName(input?.fileChangeToolNames, DEFAULT_FILE_CHANGE_TOOL_NAMES, toolName)) {
    return "file-change";
  }
  if (includesName(input?.commandToolNames, DEFAULT_COMMAND_TOOL_NAMES, toolName)) {
    return "command";
  }
  return "other";
}

function commandTextOf(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "code"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  const args = record["args"];
  if (Array.isArray(args) && args.every((entry) => typeof entry === "string")) {
    return (args as ReadonlyArray<string>).join(" ");
  }
  return undefined;
}

function isReadOnlyCommandInput(input: unknown): boolean {
  const command = commandTextOf(input);
  return command !== undefined && isReadOnlyShellCommand(command);
}

function rawWritePathOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function callTextOf(
  kind: PermissionToolKind,
  input: unknown,
  writeTargetRealPath: string | undefined,
): string {
  if (kind === "command") return commandTextOf(input) ?? "";
  if (kind === "file-change") return writeTargetRealPath ?? rawWritePathOf(input) ?? "";
  try {
    return JSON.stringify(input) ?? String(input);
  } catch {
    return String(input);
  }
}

const ASK_DETAILS: Record<PermissionDecisionReason, string> = {
  "read-only": "",
  mode: "The thread's permission mode requires approval for this call.",
  "rule-ask": "A permission rule requires approval for this call.",
  "rule-deny": "A permission rule denies this call.",
  "protected-path": "This path is protected below Full access.",
  irreversible: "This operation is irreversible.",
  "write-target-unknown": "The write target could not be resolved safely.",
  hook: "A hook requires approval for this call.",
  classifier: "The safety classifier considers this call risky.",
  "policy-unreadable": "The permission policy could not be read safely.",
};

function decide(
  action: PermissionAction,
  reason: PermissionDecisionReason,
  input: {
    readonly effectiveMode: N9HarnessRuntimeMode;
    readonly kind: PermissionToolKind;
    readonly irreversible?: IrreversibleOperation | undefined;
    readonly protectedReason?: string | undefined;
    readonly detail?: string | undefined;
  },
): PermissionEvaluation {
  return {
    action,
    reason,
    detail: input.detail ?? ASK_DETAILS[reason],
    effectiveMode: input.effectiveMode,
    kind: input.kind,
    ...(input.irreversible === undefined ? {} : { irreversible: input.irreversible }),
    ...(input.protectedReason === undefined ? {} : { protectedReason: input.protectedReason }),
  };
}

/**
 * 求值核心。顺序固定：deny 规则 > ask 规则 > 钩子/分类器 > fail-closed 条件 >
 * 受保护路径 > 模式。allow 规则只作声明保留，永远不能降低模式要求。
 */
function assess(input: PermissionEvaluationInput): PermissionEvaluation {
  const effectiveMode = stricterN9HarnessRuntimeMode(input.mode, input.managedCeiling);
  const kind = permissionToolKind(input.toolName, input);
  const irreversible = classifyIrreversibleOperation({
    toolName: input.toolName,
    input: input.input,
  });
  const protectedReason =
    kind === "file-change" && input.writeTargetRealPath !== undefined
      ? protectedPathReason({
          workspaceRoot: input.workspaceRoot,
          targetRealPath: input.writeTargetRealPath,
          n9HomeDir: input.n9HomeDir,
          caseInsensitive: input.caseInsensitivePaths,
        })
      : undefined;
  const writeTargetUnknown = kind === "file-change" && input.writeTargetRealPath === undefined;
  const rules = input.rules ?? {};
  const effectiveRules = [
    ...(rules.managed ?? []),
    ...(rules.user ?? []),
    // 项目层只能收紧：allow 在这里被丢弃。
    ...tighteningRules(rules.project),
  ];
  const callText = callTextOf(kind, input.input, input.writeTargetRealPath);
  const ruleEffects = matchingRuleEffects(effectiveRules, input.toolName, callText);
  const base = {
    effectiveMode,
    kind,
    ...(irreversible === undefined ? {} : { irreversible }),
    ...(protectedReason === undefined ? {} : { protectedReason }),
  } as const;

  // deny 是全部来源里的最严结论，先汇总再判定，避免后加的一条 ask 把 deny 降级。
  if (ruleEffects.has("deny") || input.hookVerdict === "deny") {
    return decide("deny", ruleEffects.has("deny") ? "rule-deny" : "hook", base);
  }
  if (
    ruleEffects.has("ask") ||
    input.hookVerdict === "ask" ||
    input.classifierVerdict === "risky" ||
    input.policyUnreadable === true
  ) {
    const reason: PermissionDecisionReason = ruleEffects.has("ask")
      ? "rule-ask"
      : input.hookVerdict === "ask"
        ? "hook"
        : input.classifierVerdict === "risky"
          ? "classifier"
          : "policy-unreadable";
    return decide("ask", reason, base);
  }
  if (irreversible !== undefined) {
    return decide("ask", "irreversible", { ...base, detail: irreversible.reason });
  }
  if (writeTargetUnknown) {
    return decide("ask", "write-target-unknown", base);
  }
  if (protectedReason !== undefined && effectiveMode !== "full-access") {
    return decide("ask", "protected-path", {
      ...base,
      detail: `Writes to ${protectedReason} always need approval below Full access.`,
    });
  }
  if (kind === "read-only") {
    return decide("allow", "read-only", base);
  }
  switch (effectiveMode) {
    case "approval-required":
      return decide("ask", "mode", base);
    case "auto-accept-edits":
      // 运行模式是硬上限：allow 规则不能把命令或其他动作抬到编辑同级。
      // Room coordination (ask/tell/post) is a bot's normal work at the edit level.
      return kind === "file-change" ||
        isN9RoomToolName(input.toolName) ||
        isN9DispatchToolName(input.toolName) ||
        (kind === "command" && isReadOnlyCommandInput(input.input))
        ? decide("allow", "mode", base)
        : decide("ask", "mode", base);
    case "full-access":
      return decide("allow", "mode", base);
  }
}

export function evaluateToolPermission(input: PermissionEvaluationInput): PermissionEvaluation {
  return assess(input);
}

/**
 * I4 的参考下界：只看模式、托管上限、受保护路径与不可逆操作，不看任何规则/钩子/分类器。
 * 对任意求值输入，`evaluateToolPermission(input).action` 的严格度必须不低于它。
 *
 * auto-accept-edits 对命令的下界是 allow：模式本身不强制询问，引擎默认询问更严；
 * allow 规则不得把这个保守默认降下来，所以求值结果只会更严格。
 */
export function requiredActionForMode(input: PermissionEvaluationInput): PermissionAction {
  const effectiveMode = stricterN9HarnessRuntimeMode(input.mode, input.managedCeiling);
  const kind = permissionToolKind(input.toolName, input);
  if (kind === "read-only") return "allow";
  if (
    classifyIrreversibleOperation({ toolName: input.toolName, input: input.input }) !== undefined
  ) {
    return "ask";
  }
  if (kind === "file-change" && input.writeTargetRealPath === undefined) return "ask";
  const protectedReason =
    kind === "file-change" && input.writeTargetRealPath !== undefined
      ? protectedPathReason({
          workspaceRoot: input.workspaceRoot,
          targetRealPath: input.writeTargetRealPath,
          n9HomeDir: input.n9HomeDir,
          caseInsensitive: input.caseInsensitivePaths,
        })
      : undefined;
  if (protectedReason !== undefined && effectiveMode !== "full-access") return "ask";
  if (effectiveMode === "approval-required") return "ask";
  // auto-accept-edits 与 full-access 的下界都是 allow（不可逆操作已在上面拦住）。
  return "allow";
}

export function permissionActionStrictness(action: PermissionAction): number {
  return action === "deny" ? 2 : action === "ask" ? 1 : 0;
}
