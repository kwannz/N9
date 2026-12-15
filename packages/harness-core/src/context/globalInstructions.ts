// 职责：定位用户全局指令文件：Codex 的 AGENTS.md 与 Claude Code 的 CLAUDE.md。
// 边界：纯路径计算，env 与 homeDir 由调用方注入；不检查文件是否存在。
// 不变量：CODEX_HOME / CLAUDE_CONFIG_DIR 非空时优先，否则落到 homeDir 下的 .codex / .claude。

import { normalizePath } from "./instructions.ts";

const configDir = (value: string | undefined, homeDir: string, fallback: string): string =>
  value !== undefined && value.trim() !== "" ? value : `${homeDir}/${fallback}`;

export function globalInstructionFiles(
  env: Record<string, string | undefined>,
  homeDir: string,
): { agents: string; claude: string } {
  return {
    agents: normalizePath(`${configDir(env.CODEX_HOME, homeDir, ".codex")}/AGENTS.md`),
    claude: normalizePath(`${configDir(env.CLAUDE_CONFIG_DIR, homeDir, ".claude")}/CLAUDE.md`),
  };
}
