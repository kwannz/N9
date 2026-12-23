// oxlint-disable effecttsgo/node-builtin-import, n9code/no-global-process-runtime -- Pi extensions run outside Effect and read the host process and filesystem directly.
// 职责：N9 Harness 的 Pi 权限绑定：把 harness-core 的纯求值接到 tool_call，并读取本地策略与项目规则。
// 边界：运行在 Pi 进程内，只读 Pi 公开扩展 API、环境变量与本地文件；不访问网络、不写文件。
// 不变量：读取或解析失败一律 fail closed 到询问；项目层 allow 永不生效；不可逆操作与受保护路径的审批文案每次唯一。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EMPTY_PERMISSION_POLICY,
  deniedByPolicyMessage,
  deniedToolNames,
  evaluateToolPermission,
  parsePermissionPolicyJson,
  parseProjectPermissionRulesJson,
  permissionToolKind,
  tighteningRules,
  type PermissionPolicy,
  type PermissionRule,
} from "@n9tools/harness-core/permissions";
import {
  N9_FULL_ACCESS_SKIPS_MARK,
  N9_PERMISSIONS_ACTIVE_GLOBAL,
} from "@n9tools/provider-pi/extension/constants";

/** Pi 注入扩展共享的模式变量，与 provider-pi 的常量保持一致。 */
export const N9_HARNESS_PI_RUNTIME_MODE_ENV = "N9_PI_RUNTIME_MODE";
export const N9_HARNESS_MANAGED_MAX_MODE_ENV = "N9_HARNESS_MANAGED_MAX_MODE";
export const N9_HARNESS_PERMISSION_POLICY_ENV = "N9_HARNESS_PERMISSION_POLICY";
export const N9_HARNESS_PROJECT_PERMISSIONS_ENV = "N9_HARNESS_PROJECT_PERMISSIONS";
export const N9_HARNESS_N9_HOME_ENV = "N9_HARNESS_N9_HOME";
/** `--base-dir` 的等价环境变量：service 安装把它设成真实 N9 主目录。 */
export const N9_HARNESS_N9CODE_HOME_ENV = "N9CODE_HOME";
export const N9_HARNESS_PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** 项目层规则文件，相对工作区根；只能收紧。 */
export const N9_HARNESS_PROJECT_PERMISSIONS_PATH = NodePath.join(".pi", "permissions.json");

/** 策略与项目规则文件的上限；超出时策略按不可读处理，项目文件直接忽略。 */
const MAX_POLICY_FILE_LENGTH = 64 * 1024;

export interface N9HarnessExtensionUi {
  confirm(
    title: string,
    detail: string,
    options: { readonly signal: AbortSignal },
  ): Promise<boolean>;
}

export interface N9HarnessExtensionContext {
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly ui: N9HarnessExtensionUi;
  /** Pi 的会话管理器；重建/分叉后 session id 变化，用于绑定审批文案。 */
  readonly sessionManager?:
    | { readonly getSessionId?: (() => string | undefined) | undefined }
    | undefined;
}

export interface N9HarnessToolCallEvent {
  readonly toolCallId?: string | undefined;
  readonly toolName: string;
  readonly input: unknown;
}

export type N9HarnessToolCallResult = { readonly block: true; readonly reason: string } | undefined;

/**
 * Pi 按事件名调用处理器；绑定层只注册不调用，因此参数用 never，
 * 让具体事件签名与生命周期签名都能赋给同一个 on。
 */
export type N9HarnessExtensionHandler = (event: never, ctx: N9HarnessExtensionContext) => unknown;

export interface N9HarnessExtensionApi {
  on(event: string, handler: N9HarnessExtensionHandler): void;
  getAllTools?(): ReadonlyArray<{ readonly name: string }>;
  getActiveTools?(): ReadonlyArray<string>;
  setActiveTools?(names: ReadonlyArray<string>): void;
}

export interface N9HarnessPermissionsOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** 测试用：跳过策略文件。 */
  readonly policy?: PermissionPolicy | undefined;
  /** 测试用：跳过项目规则文件。 */
  readonly projectRules?: ReadonlyArray<PermissionRule> | undefined;
  readonly readFile?: ((path: string) => Promise<string>) | undefined;
  readonly realpath?: ((path: string) => Promise<string>) | undefined;
}

interface ResolvedOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly policy: PermissionPolicy | undefined;
  readonly projectRules: ReadonlyArray<PermissionRule> | undefined;
  readonly readFile: (path: string) => Promise<string>;
  readonly realpath: (path: string) => Promise<string>;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const value = env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function resolveOptions(options: N9HarnessPermissionsOptions): ResolvedOptions {
  return {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    policy: options.policy,
    projectRules: options.projectRules,
    readFile: options.readFile ?? ((path) => NodeFSP.readFile(path, "utf8")),
    realpath: options.realpath ?? ((path) => NodeFSP.realpath(path)),
  };
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function expandPath(raw: string, cwd: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith("@")) value = value.slice(1);
  if (value === "~") value = NodeOS.homedir();
  else if (value.startsWith("~/") || value.startsWith("~\\")) {
    value = NodePath.join(NodeOS.homedir(), value.slice(2));
  }
  if (value.startsWith("file://")) {
    try {
      value = NodeURL.fileURLToPath(value);
    } catch {
      return undefined;
    }
  }
  if (value.length === 0 || value.includes("\0")) return undefined;
  return NodePath.resolve(cwd, value);
}

function rawWritePath(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/**
 * 解析写入目标的真实路径。目标不存在时退到最近存在的祖先再拼回剩余段；
 * 悬空符号链接、多硬链接文件与权限错误一律返回 undefined，让求值降为询问。
 * 多硬链接会把工作区内的路径变成工作区外数据的别名，不能按工作区写入自动批准。
 */
async function resolveWriteTargetRealPath(
  raw: string,
  cwd: string,
  realpath: (path: string) => Promise<string>,
): Promise<string | undefined> {
  const expanded = expandPath(raw, cwd);
  if (expanded === undefined) return undefined;
  let candidate = expanded;
  for (;;) {
    try {
      const real = await realpath(candidate);
      const stats = await NodeFSP.lstat(real).catch(() => undefined);
      if (stats !== undefined && stats.isFile() && stats.nlink > 1) return undefined;
      return real;
    } catch {
      // realpath 的 ENOENT 也可能是悬空符号链接：lstat 不跟随链接，能把它与真正不存在的路径区分开。
      // 目标存在却不是普通文件（悬空链接、权限问题等）时不能证明它落在工作区内，一律降为询问。
      const exists = await NodeFSP.lstat(candidate).then(
        () => true,
        (statError: NodeJS.ErrnoException) => statError.code !== "ENOENT",
      );
      if (exists) return undefined;
      const parent = NodePath.dirname(candidate);
      if (parent === candidate) return undefined;
      try {
        const realParent = await realpath(parent);
        return NodePath.join(realParent, NodePath.relative(parent, expanded));
      } catch {
        candidate = parent;
      }
    }
  }
}

async function readPolicy(
  path: string | undefined,
  options: ResolvedOptions,
): Promise<PermissionPolicy> {
  if (options.policy !== undefined) return options.policy;
  if (path === undefined) return EMPTY_PERMISSION_POLICY;
  try {
    const text = await options.readFile(path);
    if (text.length > MAX_POLICY_FILE_LENGTH) {
      return { managed: [], user: [], unreadable: true };
    }
    return parsePermissionPolicyJson(text);
  } catch (error) {
    if (isNotFound(error)) return EMPTY_PERMISSION_POLICY;
    return { managed: [], user: [], unreadable: true };
  }
}

async function readProjectRules(
  path: string,
  options: ResolvedOptions,
): Promise<ReadonlyArray<PermissionRule>> {
  if (options.projectRules !== undefined) return options.projectRules;
  try {
    const text = await options.readFile(path);
    if (text.length > MAX_POLICY_FILE_LENGTH) return [];
    return parseProjectPermissionRulesJson(text);
  } catch {
    return [];
  }
}

function policyPath(env: Readonly<Record<string, string | undefined>>, cwd: string) {
  const configured = envValue(env, N9_HARNESS_PERMISSION_POLICY_ENV);
  if (configured !== undefined) return expandPath(configured, cwd);
  const agentDir = envValue(env, N9_HARNESS_PI_AGENT_DIR_ENV);
  if (agentDir === undefined) return undefined;
  const expanded = expandPath(agentDir, cwd);
  return expanded === undefined ? undefined : NodePath.join(expanded, "permissions.json");
}

function projectRulesPath(env: Readonly<Record<string, string | undefined>>, cwd: string) {
  const configured = envValue(env, N9_HARNESS_PROJECT_PERMISSIONS_ENV);
  return configured === undefined
    ? NodePath.join(cwd, N9_HARNESS_PROJECT_PERMISSIONS_PATH)
    : expandPath(configured, cwd);
}

/** 进程内运行时世代：每次 Pi 进程/扩展加载新建，重启后旧审批文案不可能重现。 */
const RUNTIME_GENERATION = NodeCrypto.randomBytes(6).toString("hex");

/**
 * 截断的长输入必须带上完整内容的摘要：N9 的「本会话始终允许」按审批文案去重，
 * 只保留前 4000 字符会让共享前缀、不同尾部的两次调用得到同一张审批卡。
 */
function toolInputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4_000) return text;
  const digest = NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `${text.slice(0, 4_000)}\n... truncated (full input sha256: ${digest})`;
}

/**
 * 不可逆与受保护路径的每次审批都带唯一序号与运行时世代：N9 的「本会话始终允许」按文案去重，
 * 而 Pi 进程重启、扩展重载、会话重建后序号会归零；世代一换，旧文案就不能再自动放行。
 */
function approvalDetail(
  input: unknown,
  reasonDetail: string,
  irreversibleRequest: number | undefined,
  protectedPathRequest: number | undefined,
  requestGeneration: string,
): string {
  const summary = toolInputSummary(input);
  const lines = [summary];
  if (reasonDetail.length > 0) lines.push(reasonDetail);
  if (irreversibleRequest !== undefined) {
    lines.push(
      `Irreversible operation #${irreversibleRequest} [request ${requestGeneration}]: approval is required every time.`,
    );
  }
  if (protectedPathRequest !== undefined) {
    lines.push(
      `Protected path approval #${protectedPathRequest} [request ${requestGeneration}]: approval is required every time.`,
    );
  }
  return lines.join("\n\n");
}

interface PendingWriteRevalidation {
  readonly ok: boolean;
  readonly reason?: string | undefined;
}

/** 工具契约扩展在 tool_call 时登记；审批拖了很久后，写入前必须复核锁与目标指纹。 */
const PENDING_WRITE_REVALIDATIONS_GLOBAL = "__n9HarnessPendingWriteRevalidations";

async function revalidatePendingWrite(
  event: N9HarnessToolCallEvent,
): Promise<N9HarnessToolCallResult> {
  const toolCallId = event.toolCallId;
  if (toolCallId === undefined || toolCallId.length === 0) return undefined;
  const host = globalThis as Record<string, unknown>;
  const registry = host[PENDING_WRITE_REVALIDATIONS_GLOBAL];
  if (!(registry instanceof Map)) return undefined;
  const validator = registry.get(toolCallId) as
    | (() => Promise<PendingWriteRevalidation | undefined>)
    | undefined;
  if (typeof validator !== "function") return undefined;
  try {
    const result = await validator();
    if (result === undefined || result.ok) return undefined;
    return {
      block: true,
      reason:
        typeof result.reason === "string" && result.reason.length > 0
          ? result.reason
          : `${event.toolName} was blocked because its path lock could not be revalidated.`,
    };
  } catch {
    return {
      block: true,
      reason: `${event.toolName} was blocked because its path lock could not be revalidated.`,
    };
  }
}

export interface N9HarnessPermissionEnforcer {
  check(
    event: N9HarnessToolCallEvent,
    ctx: N9HarnessExtensionContext,
  ): Promise<N9HarnessToolCallResult>;
  /** 当前目录下合并后的规则；供隐藏整工具 deny 使用。 */
  rulesFor(cwd: string): Promise<ReadonlyArray<PermissionRule>>;
  /** 会话重建/切换/分叉时调用：序号继续单调，世代标签换新。 */
  beginSession(input?: { readonly sessionId?: string | undefined }): void;
}

/** 构造一次会话的判定器；序号与世代都按实例隔离。 */
export function createN9HarnessPermissionEnforcer(
  rawOptions: N9HarnessPermissionsOptions = {},
): N9HarnessPermissionEnforcer {
  const options = resolveOptions(rawOptions);
  let irreversibleCount = 0;
  let protectedPathCount = 0;
  let sessionEpoch = 0;
  let sessionTag = "";

  const requestGeneration = (): string =>
    `${RUNTIME_GENERATION}${sessionTag === "" ? "" : `-${sessionTag}`}-${sessionEpoch}`;

  const beginSession = (input: { readonly sessionId?: string | undefined } = {}): void => {
    sessionEpoch += 1;
    const sessionId = input.sessionId;
    sessionTag =
      sessionId === undefined || sessionId.length === 0
        ? ""
        : NodeCrypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 4);
  };

  const check = async (
    event: N9HarnessToolCallEvent,
    ctx: N9HarnessExtensionContext,
  ): Promise<N9HarnessToolCallResult> => {
    try {
      const kind = permissionToolKind(event.toolName);
      const root = (await options.realpath(ctx.cwd).catch(() => undefined)) ?? ctx.cwd;
      // N9 的主目录可由 --base-dir / N9CODE_HOME 迁移；只认 ~/.n9 会把真实主目录当普通工作区。
      const configuredN9Home =
        envValue(options.env, N9_HARNESS_N9_HOME_ENV) ??
        envValue(options.env, N9_HARNESS_N9CODE_HOME_ENV);
      const n9HomeExpanded =
        expandPath(configuredN9Home ?? "~/.n9", ctx.cwd) ?? NodePath.join(NodeOS.homedir(), ".n9");
      const n9Home =
        (await options.realpath(n9HomeExpanded).catch(() => undefined)) ?? n9HomeExpanded;
      const policy = await readPolicy(policyPath(options.env, ctx.cwd), options);
      const project = await readProjectRules(
        projectRulesPath(options.env, ctx.cwd) ??
          NodePath.join(ctx.cwd, N9_HARNESS_PROJECT_PERMISSIONS_PATH),
        options,
      );
      let writeTargetRealPath: string | undefined;
      if (kind === "file-change") {
        const raw = rawWritePath(event.input);
        writeTargetRealPath =
          raw === undefined
            ? undefined
            : await resolveWriteTargetRealPath(raw, ctx.cwd, options.realpath);
      }
      const permissionInput = {
        managedCeiling: envValue(options.env, N9_HARNESS_MANAGED_MAX_MODE_ENV),
        workspaceRoot: root,
        n9HomeDir: n9Home,
        toolName: event.toolName,
        input: event.input,
        ...(writeTargetRealPath === undefined ? {} : { writeTargetRealPath }),
        rules: {
          managed: policy.managed,
          user: policy.user,
          project,
        },
        policyUnreadable: policy.unreadable,
        caseInsensitivePaths: options.platform === "darwin" || options.platform === "win32",
      };
      const decision = evaluateToolPermission({
        ...permissionInput,
        mode: envValue(options.env, N9_HARNESS_PI_RUNTIME_MODE_ENV),
      });
      if (decision.action === "allow") return await revalidatePendingWrite(event);
      if (decision.action === "deny") {
        return { block: true, reason: deniedByPolicyMessage(event.toolName) };
      }
      // 以「操作本身是否不可逆/受保护」为准，而不是本次结论的理由：ask 规则先命中时
      // reason 是 rule-ask，但同样不能因一次「本会话始终允许」被去重放行。
      const irreversibleRequest =
        decision.irreversible === undefined ? undefined : ++irreversibleCount;
      const protectedPathRequest =
        decision.protectedReason === undefined ? undefined : ++protectedPathCount;
      // 规则 ask 会覆盖结论里的 detail；不可逆操作的警告仍要显示，不能只剩一句“规则要求审批”。
      const detail =
        decision.irreversible === undefined || decision.detail === decision.irreversible.reason
          ? decision.detail
          : `${decision.detail}\n\n${decision.irreversible.reason}`;
      // 只有完全访问模式本来就不问的操作才带标记；每种模式都要问的操作始终等用户。
      const fullAccessSkips =
        evaluateToolPermission({ ...permissionInput, mode: "full-access" }).action === "allow";
      let approved = false;
      try {
        approved = await ctx.ui.confirm(
          `Allow ${event.toolName}?${fullAccessSkips ? N9_FULL_ACCESS_SKIPS_MARK : ""}`,
          approvalDetail(
            event.input,
            detail,
            irreversibleRequest,
            protectedPathRequest,
            requestGeneration(),
          ),
          { signal: ctx.signal },
        );
      } catch {
        // 审批通道异常等价于拒绝：绝不因为 UI 失败而放行。
        approved = false;
      }
      return approved
        ? await revalidatePendingWrite(event)
        : { block: true, reason: `${event.toolName} was declined in N9.` };
    } catch {
      // 绑定层自身的任何错误都 fail closed：先询问一次，而不是放行。
      try {
        const approved = await ctx.ui.confirm(
          `Allow ${event.toolName}?`,
          `${toolInputSummary(event.input)}\n\nRequest ${requestGeneration()}: this approval cannot be reused.`,
          { signal: ctx.signal },
        );
        return approved
          ? await revalidatePendingWrite(event)
          : { block: true, reason: `${event.toolName} was declined in N9.` };
      } catch {
        return { block: true, reason: `${event.toolName} was declined in N9.` };
      }
    }
  };

  const rulesFor = async (cwd: string): Promise<ReadonlyArray<PermissionRule>> => {
    const policy = await readPolicy(policyPath(options.env, cwd), options);
    const project = await readProjectRules(
      projectRulesPath(options.env, cwd) ?? NodePath.join(cwd, N9_HARNESS_PROJECT_PERMISSIONS_PATH),
      options,
    );
    return [...policy.managed, ...policy.user, ...tighteningRules(project)];
  };

  return { check, rulesFor, beginSession };
}

/** 把规则里整工具 deny 的工具从 Pi 的活动工具列表移除；没有该 API 时静默跳过。 */
async function hideDeniedTools(
  pi: N9HarnessExtensionApi,
  enforcer: N9HarnessPermissionEnforcer,
  cwd: string,
): Promise<void> {
  if (
    pi.getAllTools === undefined ||
    pi.getActiveTools === undefined ||
    pi.setActiveTools === undefined
  ) {
    return;
  }
  const allTools = pi.getAllTools();
  const rules = await enforcer.rulesFor(cwd);
  const denied = deniedToolNames(
    rules,
    allTools.map((tool) => tool.name),
  );
  if (denied.length === 0) return;
  const active = pi.getActiveTools();
  const kept = active.filter((name) => !denied.includes(name));
  if (kept.length !== active.length) pi.setActiveTools(kept);
}

/** Pi 没有独立的 switch/fork 事件：它们以 session_start 的 reason 出现，其余在这里覆盖。 */
const SESSION_LIFECYCLE_EVENTS = [
  "session_start",
  "session_shutdown",
  "session_before_switch",
  "session_before_fork",
  "session_tree",
] as const;

export function registerN9HarnessPermissions(
  pi: N9HarnessExtensionApi,
  options: N9HarnessPermissionsOptions = {},
): void {
  const enforcer = createN9HarnessPermissionEnforcer(options);
  pi.on("tool_call", (event, ctx) => {
    return enforcer.check(event as N9HarnessToolCallEvent, ctx);
  });
  // 每个会话生命周期事件都换新世代：序号继续单调，旧审批文案无法在新会话里复用。
  const beginSession = (_event: never, ctx: N9HarnessExtensionContext): void => {
    enforcer.beginSession({ sessionId: ctx.sessionManager?.getSessionId?.() });
  };
  for (const event of SESSION_LIFECYCLE_EVENTS) {
    pi.on(event, beginSession);
  }
  pi.on("session_start", (_event, ctx) => hideDeniedTools(pi, enforcer, ctx.cwd));
  pi.on("model_select", (_event, ctx) => hideDeniedTools(pi, enforcer, ctx.cwd));
}

/**
 * 同进程内告诉基础 Pi 扩展“审批由本扩展负责”。用全局标记而不是环境变量：
 * 本扩展加载失败时标记不会出现，基础扩展继续做审批（fail-closed）。
 */
export default async function n9HarnessPermissionsExtension(
  pi: N9HarnessExtensionApi,
): Promise<void> {
  registerN9HarnessPermissions(pi);
  (globalThis as Record<string, unknown>)[N9_PERMISSIONS_ACTIVE_GLOBAL] = true;
}
