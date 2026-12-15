// 职责：CLI 命令名 n9 与旧名 t4 的弃用提示判定。
// 边界：纯函数，入口 bin.ts 在任何运行时加载前调用；不负责安装 n9 启动器。
// 不变量：只对交互式终端里的用户命令提示，且只写 stderr；内部子命令、版本探测与独立可执行文件
// （其文件名仍是发布产物的 t4）一律静默，因为它们的输出被机器读取或会刷屏。

export const CLI_NAME = "n9";
export const LEGACY_CLI_NAME = "t4";

const INTERNAL_COMMANDS = new Set([
  "acp-mcp-bridge",
  "acp-mcp-call",
  "--version",
  "-v",
  "--help",
  "-h",
]);

function commandBasename(entry: string): string {
  const base = entry.replaceAll("\\", "/").split("/").at(-1) ?? "";
  return base.replace(/\.(?:cmd|exe|mjs|cjs|js)$/i, "").toLowerCase();
}

/** The notice to print when the `t4` alias of the npm package runs a user command, else undefined. */
export function legacyCliNotice(input: {
  readonly argv: ReadonlyArray<string>;
  readonly isExecutable: boolean;
  readonly interactive: boolean;
}): string | undefined {
  if (input.isExecutable || !input.interactive) return undefined;
  if (commandBasename(input.argv[1] ?? "") !== LEGACY_CLI_NAME) return undefined;
  const command = input.argv[2];
  if (command !== undefined && (command.startsWith("__") || INTERNAL_COMMANDS.has(command))) {
    return undefined;
  }
  return `\`${LEGACY_CLI_NAME}\` is now \`${CLI_NAME}\`. The \`${LEGACY_CLI_NAME}\` command still works for now; use \`${CLI_NAME}\` instead.\n`;
}
