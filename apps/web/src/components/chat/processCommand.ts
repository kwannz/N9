// 职责：composer 侧的流程命令语法入口：识别 `/bug-fix` 等前缀，取出任务原文。
// 边界：只做字符串解析；路由枚举与分类在服务端 process/router.ts，客户端不复制其逻辑。
// 核心不变量：命令必须在消息开头且后接空白或结尾；列表与服务端 PROCESS_COMMANDS 一一对应。

export interface ProcessCommandEntry {
  readonly command: string;
  readonly route: string;
  readonly task: string;
}

export const PROCESS_COMMAND_ENTRIES: ReadonlyArray<{
  readonly command: string;
  readonly route: string;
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

export const readProcessCommandEntry = (prompt: string): ProcessCommandEntry | undefined => {
  const trimmed = prompt.trimStart();
  for (const { command, route } of PROCESS_COMMAND_ENTRIES) {
    if (!trimmed.startsWith(command)) continue;
    const rest = trimmed.slice(command.length);
    if (rest === "" || /^\s/u.test(rest)) return { command, route, task: rest.trim() };
  }
  return undefined;
};
