// 职责：维护厂商 CLI 安装命令与安装目录推导，供服务端 PATH 增强与客户端引导共用。
// 边界与依赖：纯 env 字符串逻辑，不读文件系统；Windows 变量名按大小写不敏感解析。
// 核心不变量：目录列表去重且忽略空值；Windows 额外探测 %APPDATA%\npm 与 npm_config_prefix；
// N9 自管目录永远排在最后，绝不遮蔽用户自己安装的 CLI。

/**
 * The folder holding the launchers N9 owns: the Pi bundled with the desktop app, and CLIs it
 * downloaded from npm. The server sets it on its own environment, where a PATH entry would not
 * last: the desktop replaces the server's PATH once the login shell answers.
 */
export const MANAGED_CLI_DIRECTORY_ENV = "N9CODE_MANAGED_CLI_DIR";

/**
 * Pi inside the desktop app (Electron reads an asar) and beside the standalone `n9`, which starts it
 * through the subcommand because a single executable is not a Node that runs any script.
 */
export const BUNDLED_PI_ARCHIVE = "pi.asar";
export const BUNDLED_PI_DIRECTORY = "pi";
export const BUNDLED_PI_SUBCOMMAND = "__bundled-pi";
export const BUNDLED_PI_ENTRY = "n9-pi.mjs";
/** A single executable can `require` a file but not `import` one; this file does the import. */
export const BUNDLED_PI_STANDALONE_ENTRY = "n9-pi.cjs";
/** Claude Code as Anthropic published it on npm, untouched, plus its version and checksum. */
export const BUNDLED_CLAUDE_ARCHIVE = "claude-code.tgz";
export const BUNDLED_CLAUDE_MANIFEST = "claude-code.json";
/** Set on the server's environment only while the app it runs from includes Pi. */
export const BUNDLED_PI_ENTRY_ENV = "N9CODE_BUNDLED_PI_ENTRY";

/** What a person types to run Pi: the bundled launcher's folder is not on their own PATH. */
export function piTerminalCommand(env: NodeJS.ProcessEnv): string {
  const directory = env[MANAGED_CLI_DIRECTORY_ENV];
  if (!env[BUNDLED_PI_ENTRY_ENV] || !directory) return "pi";
  return directory.includes("\\") ? `${directory}\\pi.cmd` : `${directory}/pi`;
}

/**
 * The vendors' own install commands for the CLIs N9 can set up. The server runs these and the
 * clients show them, so both read this one table. None needs sudo, and only Pi needs Node.
 * The connect timeout keeps a blocked vendor host from holding up the npm fallback.
 */
const VENDOR_CLI_INSTALL_COMMANDS = {
  claudeAgent: {
    binary: "claude",
    posix: "curl -fsSL --connect-timeout 15 https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    binary: "codex",
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix:
      "curl -fsSL --connect-timeout 15 https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  antigravity: {
    binary: "agy",
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
  pi: {
    binary: "pi",
    // Pi runs on Node, so its installer is npm. ~/.local needs no sudo and is on every provider's PATH.
    posix:
      'npm install -g --ignore-scripts --prefix "$HOME/.local" @earendil-works/pi-coding-agent',
    windows: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
  },
} as const;

export type VendorCliInstallDriver = keyof typeof VENDOR_CLI_INSTALL_COMMANDS;

function isVendorCliInstallDriver(driver: string): driver is VendorCliInstallDriver {
  return Object.hasOwn(VENDOR_CLI_INSTALL_COMMANDS, driver);
}

export function vendorCliInstallCommand(
  driver: VendorCliInstallDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
): string {
  const commands = VENDOR_CLI_INSTALL_COMMANDS[driver];
  return platform === "windows" ? commands.windows : commands.posix;
}

export function vendorCliBinary(driver: VendorCliInstallDriver): string {
  return VENDOR_CLI_INSTALL_COMMANDS[driver].binary;
}

interface InstallDirectoryInput {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

function readEnv(input: InstallDirectoryInput, name: string): string | undefined {
  const windows = input.platform === "win32";
  const value = (
    windows
      ? Object.entries(input.env).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : input.env[name]
  )?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function normalizeWindowsDirectory(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const slashed = trimmed.replaceAll("/", "\\");
  const normalized = slashed.startsWith("\\\\")
    ? `\\\\${slashed.slice(2).replace(/\\+/gu, "\\")}`
    : slashed.replace(/\\+/gu, "\\");
  const withoutTrailing = normalized.replace(/\\+$/u, "");
  if (withoutTrailing.length === 0) return "\\";
  return /^[A-Za-z]:$/u.test(withoutTrailing) ? `${withoutTrailing}\\` : withoutTrailing;
}

function joinWindowsPath(base: string, ...segments: ReadonlyArray<string>): string {
  const withoutTrailing = base.replace(/[\\/]+$/u, "");
  const root = withoutTrailing.length === 0 ? base.replaceAll("/", "\\") : withoutTrailing;
  const suffix = segments
    .map((segment) => segment.replace(/^[\\/]+|[\\/]+$/gu, ""))
    .filter((segment) => segment.length > 0);
  return suffix.length === 0 ? root : `${root}\\${suffix.join("\\")}`;
}

/**
 * Where each script puts its CLI, given the env the script runs with. None of them changes the
 * PATH of a process that is already running, so the server appends these to the PATH it gives
 * providers.
 */
function vendorCliInstallDirectory(
  driver: VendorCliInstallDriver,
  input: InstallDirectoryInput,
): string | undefined {
  const windows = input.platform === "win32";
  if (!windows) return `${readEnv(input, "HOME") ?? input.home}/.local/bin`;
  const profile =
    normalizeWindowsDirectory(readEnv(input, "USERPROFILE")) ??
    input.home.trim().replace(/[\\/]+$/u, "");
  const localAppData =
    normalizeWindowsDirectory(readEnv(input, "LOCALAPPDATA")) ??
    joinWindowsPath(profile, "AppData\\Local");
  switch (driver) {
    case "claudeAgent":
      return joinWindowsPath(profile, ".local\\bin");
    case "codex":
      return joinWindowsPath(localAppData, "Programs\\OpenAI\\Codex\\bin");
    case "antigravity":
      return joinWindowsPath(localAppData, "agy\\bin");
    case "pi":
      // npm's own folders, which windowsNpmInstallDirectories adds.
      return undefined;
  }
}

/** npm's global bin shims live directly in the prefix on Windows, not in a bin subfolder. */
function windowsNpmInstallDirectories(input: InstallDirectoryInput): ReadonlyArray<string> {
  const directories: Array<string> = [];
  const appData = normalizeWindowsDirectory(readEnv(input, "APPDATA"));
  if (appData !== undefined) directories.push(joinWindowsPath(appData, "npm"));
  const npmPrefix = normalizeWindowsDirectory(readEnv(input, "NPM_CONFIG_PREFIX"));
  if (npmPrefix !== undefined) directories.push(npmPrefix);
  return directories;
}

export function vendorCliInstallDirectories(input: InstallDirectoryInput): ReadonlyArray<string> {
  const drivers = Object.keys(VENDOR_CLI_INSTALL_COMMANDS).filter(isVendorCliInstallDriver);
  const directories = drivers.flatMap((driver) => vendorCliInstallDirectory(driver, input) ?? []);
  if (input.platform === "win32") directories.push(...windowsNpmInstallDirectories(input));
  const managed = readEnv(input, MANAGED_CLI_DIRECTORY_ENV);
  if (managed !== undefined) directories.push(managed);
  const seen = new Set<string>();
  const unique: Array<string> = [];
  for (const directory of directories) {
    if (directory.length === 0) continue;
    const key = input.platform === "win32" ? directory.toLowerCase() : directory;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(directory);
  }
  return unique;
}
