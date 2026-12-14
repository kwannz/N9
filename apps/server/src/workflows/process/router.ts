// 职责：任务到流程的路由：显式命令优先，否则一次结构化分类，非法枚举重试一次后问人。
// 边界：纯逻辑；分类请求由调用方用 `judgment and prose` 角色模型执行，本文件不发请求。
// 核心不变量：输出只能是固定枚举；枚举外的值绝不猜成某个流程；两次非法即停下问人；
// disallowDirect 下任何一次 direct 都无效，绝不放行 direct。

import { judgmentModel, modelIdOf, parseRoleModels, type RoleModelTable } from "./escalation.ts";

export const FORCED_PROCESS_ROUTES = [
  "investigation",
  "bug-fix",
  "feature",
  "refactoring",
  "perf-issue",
  "prototype",
  "figure-it-out",
  "greenfield",
] as const;

export const PROCESS_ROUTES = [...FORCED_PROCESS_ROUTES, "direct"] as const;

export type ProcessRoute = (typeof PROCESS_ROUTES)[number];

/** 显式命令到流程；命令名是用户键入的短形式，流程名是内置 playbook 的名字。 */
export const PROCESS_COMMANDS: ReadonlyArray<{
  readonly command: string;
  readonly route: ProcessRoute;
}> = [
  { command: "/investigate", route: "investigation" },
  { command: "/bug-fix", route: "bug-fix" },
  { command: "/feature", route: "feature" },
  { command: "/refactor", route: "refactoring" },
  { command: "/perf", route: "perf-issue" },
  { command: "/prototype", route: "prototype" },
  { command: "/figure-it-out", route: "figure-it-out" },
  { command: "/greenfield", route: "greenfield" },
];

export const ROUTE_SYSTEM = [
  "You route a coding task to one process.",
  `Answer with exactly one of: ${PROCESS_ROUTES.join(", ")}.`,
  "Use direct for a trivial task that needs no process.",
  "Return only the word, with no punctuation or explanation.",
].join("\n");

export const ROUTE_SYSTEM_FORCED = [
  "You route a coding task to one development process.",
  `You must choose exactly one of these 8 processes: ${FORCED_PROCESS_ROUTES.join(", ")}.`,
  "Use investigation for concept exploration, troubleshooting, or research.",
  "Use greenfield for building from 0 to 1 or cross-module construction.",
  "Use bug-fix for fixing a known bug, feature for adding or changing a feature, refactoring for restructuring without behavior change, perf-issue for performance work, prototype for a quick prototype, and figure-it-out for exploratory implementation.",
  "Never return direct; direct is not allowed for this task.",
  "Return only the process word, with no punctuation or explanation.",
].join("\n");

export const routePrompt = (task: string): string => `Route this task:\n\n${task.trim()}`;

const classificationRequest = (task: string, model: string, disallowDirect = false) => ({
  model,
  system: disallowDirect ? ROUTE_SYSTEM_FORCED : ROUTE_SYSTEM,
  prompt: routePrompt(task),
  responseFormat: "one-of" as const,
  routes: disallowDirect ? FORCED_PROCESS_ROUTES : PROCESS_ROUTES,
});

export interface CommandMatch {
  readonly route: ProcessRoute;
  readonly command: string;
  /** 命令之后的任务原文。 */
  readonly task: string;
}

/** 显式命令：只在消息开头、命令后是空白或结尾时生效。 */
export const parseProcessCommand = (text: string): CommandMatch | undefined => {
  const trimmed = text.trimStart();
  for (const { command, route } of PROCESS_COMMANDS) {
    if (!trimmed.startsWith(command)) continue;
    const rest = trimmed.slice(command.length);
    if (rest === "" || /^\s/u.test(rest)) {
      return { route, command, task: rest.trim() };
    }
  }
  return undefined;
};

const isRoute = (value: string): value is ProcessRoute =>
  (PROCESS_ROUTES as ReadonlyArray<string>).includes(value);

/** 枚举外的值绝不映射成某个流程；引号、代码围栏与句末标点被容忍。 */
export const readRoute = (raw: unknown): ProcessRoute | undefined => {
  if (typeof raw !== "string") {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const value = (raw as Record<string, unknown>).route;
      return typeof value === "string" ? readRoute(value) : undefined;
    }
    return undefined;
  }
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  const unquoted = text.replace(/[.,;:!?]+$/u, "").trim();
  const quoted = /^["'`](.*)["'`]$/u.exec(unquoted)?.[1]?.trim();
  const bare = (quoted ?? unquoted).toLowerCase();
  if (isRoute(bare)) return bare;
  if (bare.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(bare);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>).route;
        if (typeof value === "string" && isRoute(value.trim().toLowerCase())) {
          return value.trim().toLowerCase() as ProcessRoute;
        }
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/** 与 harness-core 的 ConformanceTier 同形；路由层不依赖 harness-core 包。 */
export type ProcessModeTier = "A" | "B" | "C";

export type ProcessAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: string };

/**
 * 准入拦截：只有明确为 C 档的模型被拒绝。没有画像（tier 缺失）的模型与
 * 非 T4 Harness provider 不受拦截；C 档仍可普通对话，但不能启动流程。
 */
export const admitProcessModel = (tier: ProcessModeTier | undefined): ProcessAdmission => {
  if (tier !== "C") return { admitted: true };
  return {
    admitted: false,
    reason:
      "Conformance tier C: this model is unreliable at tool calls, structured submission, or clean aborts. Process mode is unavailable; use a different model or re-run the admission test.",
  };
};

export type RouteDecision =
  | { readonly kind: "explicit"; readonly route: ProcessRoute; readonly task: string }
  | { readonly kind: "classified"; readonly route: ProcessRoute; readonly task: string }
  | {
      readonly kind: "rejected";
      readonly route: ProcessRoute;
      readonly task: string;
      readonly reason: string;
    }
  | { readonly kind: "ask-human"; readonly task: string; readonly reason: string };

const routeAdmitted = (
  decision: {
    readonly kind: "explicit" | "classified";
    readonly route: ProcessRoute;
    readonly task: string;
  },
  tier: ProcessModeTier | undefined,
): RouteDecision => {
  // direct 不启动流程，C 档模型仍可走普通对话。
  if (decision.route === "direct") return decision;
  const admission = admitProcessModel(tier);
  return admission.admitted
    ? decision
    : { ...decision, kind: "rejected", reason: admission.reason };
};

/** Ultracode 画像开启时 `avoidDirect` 为 true：实质任务不取 direct；`disallowDirect` 下 direct 始终非法。 */
export interface RouteOptions {
  readonly avoidDirect?: boolean;
  readonly disallowDirect?: boolean;
  readonly tier?: ProcessModeTier;
}

const routeOptionsOf = (options?: RouteOptions | ProcessModeTier): RouteOptions =>
  typeof options === "string" ? { tier: options } : (options ?? {});

/** 显式命令优先；没有命令时返回 undefined，交给分类。 */
export const routeExplicitCommand = (
  task: string,
  options?: RouteOptions | ProcessModeTier,
): RouteDecision | undefined => {
  const explicit = parseProcessCommand(task);
  return explicit === undefined
    ? undefined
    : routeAdmitted(
        { kind: "explicit", route: explicit.route, task: explicit.task },
        routeOptionsOf(options).tier,
      );
};

/**
 * 读一次分类结果：枚举外返回 undefined。Ultracode 下第一次 direct 无效、最后一次放行；
 * `disallowDirect` 下任何一次 direct 都无效，两次均失败就问人，绝不放行 direct。
 * 异步调用方用它与 routeAskHuman 组成与 routeTask 相同的重试规则。
 */
export const routeReadAttempt = (
  task: string,
  raw: unknown,
  options?: RouteOptions | ProcessModeTier,
  finalAttempt = false,
): RouteDecision | undefined => {
  const routeOptions = routeOptionsOf(options);
  const route = readRoute(raw);
  if (route === undefined) return undefined;
  if (route === "direct" && routeOptions.disallowDirect === true) return undefined;
  if (routeOptions.avoidDirect === true && route === "direct" && !finalAttempt) return undefined;
  return routeAdmitted({ kind: "classified", route, task }, routeOptions.tier);
};

export type AskHumanDecision = Extract<RouteDecision, { readonly kind: "ask-human" }>;

/** 两次都没有合法枚举时停下问人，不猜流程。 */
export const routeAskHuman = (
  task: string,
  options?: RouteOptions | ProcessModeTier,
): AskHumanDecision => {
  const routeOptions = routeOptionsOf(options);
  const reason =
    routeOptions.disallowDirect === true
      ? `Direct routing is not allowed for this task. The task could not be routed to one of: ${FORCED_PROCESS_ROUTES.join(", ")}.`
      : routeOptions.avoidDirect === true
        ? `Ultracode does not route a substantive task direct. The task could not be routed to one of: ${FORCED_PROCESS_ROUTES.join(", ")}.`
        : `The task could not be routed to one of: ${PROCESS_ROUTES.join(", ")}.`;
  return { kind: "ask-human", task, reason };
};

/**
 * 一次分类尝试返回 unknown；非法枚举或抛错都算无效，第二次仍无效就问人。
 * `tier` 是该线程当前模型的准入档位；C 档在路由到任何流程时被拒绝。
 * `avoidDirect` 下第一次 direct 算无效，重试后仍取 direct 则按普通回合放行。
 * `disallowDirect` 下 direct 始终无效，两次都失败就问人。
 */
export const routeTask = (
  text: string,
  classify: (attempt: 1 | 2) => unknown,
  options?: RouteOptions | ProcessModeTier,
): RouteDecision => {
  const task = text.trim();
  const routeOptions = routeOptionsOf(options);
  const explicit = routeExplicitCommand(task, routeOptions);
  if (explicit !== undefined) return explicit;
  for (const attempt of [1, 2] as const) {
    let raw: unknown;
    try {
      raw = classify(attempt);
    } catch {
      raw = undefined;
    }
    const decision = routeReadAttempt(task, raw, routeOptions, attempt === 2);
    if (decision !== undefined) return decision;
  }
  return routeAskHuman(task, routeOptions);
};

/** 分类由设置里 `judgment and prose` 角色的模型执行；没有配置时回退到固定顺序。 */
export const classifierModel = (roleModelsText: string): string | undefined => {
  const value = judgmentModel(parseRoleModels(roleModelsText));
  return value === undefined ? undefined : modelIdOf(value);
};

/** 路由名到内置 playbook 名。`direct` 没有 playbook。 */
export const playbookNameFor = (route: ProcessRoute): string | undefined =>
  route === "direct" ? undefined : `process-${route}`;

/** 让调用方能按角色表构建分类器，而不用知道解析细节。 */
export const classifierFor = (roleModelsText: string, disallowDirect = false) => {
  const table: RoleModelTable = parseRoleModels(roleModelsText);
  const model = judgmentModel(table);
  return model === undefined
    ? undefined
    : {
        model: modelIdOf(model),
        request: (task: string) => classificationRequest(task, modelIdOf(model), disallowDirect),
      };
};
