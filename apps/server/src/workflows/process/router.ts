// 职责：任务到流程的路由：显式命令优先，否则一次结构化分类，非法枚举重试一次后问人。
// 边界：纯逻辑；分类请求由调用方用 `judgment and prose` 角色模型执行，本文件不发请求。
// 核心不变量：输出只能是固定枚举；枚举外的值绝不猜成某个流程；两次非法即停下问人。

import { judgmentModel, modelIdOf, parseRoleModels, type RoleModelTable } from "./escalation.ts";

export const PROCESS_ROUTES = [
  "investigation",
  "bug-fix",
  "feature",
  "refactoring",
  "perf-issue",
  "prototype",
  "figure-it-out",
  "direct",
] as const;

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
];

export const ROUTE_SYSTEM = [
  "You route a coding task to one process.",
  `Answer with exactly one of: ${PROCESS_ROUTES.join(", ")}.`,
  "Use direct for a trivial task that needs no process.",
  "Return only the word, with no punctuation or explanation.",
].join("\n");

export const routePrompt = (task: string): string => `Route this task:\n\n${task.trim()}`;

const classificationRequest = (task: string, model: string) => ({
  model,
  system: ROUTE_SYSTEM,
  prompt: routePrompt(task),
  responseFormat: "one-of" as const,
  routes: PROCESS_ROUTES,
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

export type RouteDecision =
  | { readonly kind: "explicit"; readonly route: ProcessRoute; readonly task: string }
  | { readonly kind: "classified"; readonly route: ProcessRoute; readonly task: string }
  | { readonly kind: "ask-human"; readonly task: string; readonly reason: string };

/**
 * 一次分类尝试返回 unknown；非法枚举或抛错都算一次无效尝试。
 * 第二次仍无效就停下问人，绝不把无法识别的任务塞进某个流程。
 */
export const routeTask = (text: string, classify: (attempt: 1 | 2) => unknown): RouteDecision => {
  const task = text.trim();
  const explicit = parseProcessCommand(task);
  if (explicit !== undefined) {
    return { kind: "explicit", route: explicit.route, task: explicit.task };
  }
  for (const attempt of [1, 2] as const) {
    let raw: unknown;
    try {
      raw = classify(attempt);
    } catch {
      raw = undefined;
    }
    const route = readRoute(raw);
    if (route !== undefined) return { kind: "classified", route, task };
  }
  return {
    kind: "ask-human",
    task,
    reason: `The task could not be routed to one of: ${PROCESS_ROUTES.join(", ")}.`,
  };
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
export const classifierFor = (roleModelsText: string) => {
  const table: RoleModelTable = parseRoleModels(roleModelsText);
  const model = judgmentModel(table);
  return model === undefined
    ? undefined
    : {
        model: modelIdOf(model),
        request: (task: string) => classificationRequest(task, modelIdOf(model)),
      };
};
