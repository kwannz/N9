/**
 * 职责：读取随产品发布的内置动态 workflow 脚本，并判定线程 provider 是否真的能联网搜索。
 * 边界：只做资源读取、配置解析与静态预检，不启动运行；能力名单按适配器证据保守登记。
 * 不变量：Codex 的 config.toml/launchArgs 关闭 web_search 时视为无工具；按名称启动再查一次，失败关闭；
 *           内置名优先于用户同名保存命令。
 */
// oxlint-disable effecttsgo/node-builtin-import -- 内置脚本是随产物发布的文本资源，需要同步读取与 SEA 资源接口
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { CodexSettings } from "@t4tools/contracts";
import { preflight, type PreflightResult } from "@t4tools/dynamic-workflow/preflight";
import { isClaudeAcpConfig } from "@t4tools/provider-acp-registry/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const DEEP_RESEARCH_NAME = "deep-research";

export interface BuiltinWorkflowSource {
  readonly name: string;
  readonly description: string;
  readonly source: string;
  /** 审批卡与脚本副本可读的路径；SEA 里是资源键。 */
  readonly scriptPath: string;
  readonly meta: PreflightResult["meta"];
}

/** 普通构建把它复制到 `dist/builtin/deepResearch.js`；单文件可执行版本把它嵌成同名 SEA 资源。 */
const DEEP_RESEARCH_ASSET_KEY = "builtin/deepResearch.js";
const DEEP_RESEARCH_URL = new URL("./builtin/deepResearch.js", import.meta.url);

/**
 * 适配器确实把联网搜索做成工具的驱动：codex、opencode、antigravity、muse 与 Claude Code。
 * D14 的 Claude 排除已撤销：claudeAgent / 旧记录里的 claude 都有 WebSearch 工具；
 * 其余驱动在仓储里没有证据，一律隐藏。
 */
const WEB_SEARCH_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "opencode",
  "antigravity",
  "muse",
  "claudeAgent",
  "claude",
]);

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

/** `~` 只在开头展开；与 Provider 的 CODEX_HOME 解析保持一致。 */
const expandHome = (value: string): string =>
  value === "~"
    ? NodeOS.homedir()
    : value.startsWith("~/")
      ? NodePath.join(NodeOS.homedir(), value.slice(2))
      : value;

/** 去掉引号，供 `-c key="value"` 与 TOML 字符串共用。 */
const unquote = (value: string): string => {
  const trimmed = value.trim();
  const first = trimmed[0];
  if (first !== '"' && first !== "'") return trimmed;
  const last = trimmed.lastIndexOf(first);
  return last > 0 ? trimmed.slice(1, last) : trimmed;
};

/**
 * 按 shell 习惯切分 launchArgs：引号内的空格属于同一个词，反斜杠转义下一个字符。
 * 只用于读 `web_search`，不解释命令替换或环境变量。
 */
const tokenizeLaunchArgs = (args: string): ReadonlyArray<string> => {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let started = false;
  for (let index = 0; index < args.length; index += 1) {
    const character = args[index] ?? "";
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else if (character === "\\" && quote === '"' && index + 1 < args.length) {
        index += 1;
        current += args[index] ?? "";
      } else current += character;
      started = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    if (character === "\\" && index + 1 < args.length) {
      index += 1;
      current += args[index] ?? "";
      started = true;
      continue;
    }
    current += character;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
};

/**
 * launchArgs 里的 `-c web_search="disabled"` / `--config web_search=disabled` 覆盖 config.toml。
 * 返回 undefined 表示没有设置；只看最后出现的赋值，其他 -c 配置原样忽略。
 */
export const launchArgsWebSearchDisabled = (args: string): boolean | undefined => {
  const tokens = tokenizeLaunchArgs(args);
  let disabled: boolean | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    let assignment: string | undefined;
    if (token === "-c" || token === "--config") {
      assignment = tokens[index + 1];
      index += 1;
    } else if (token.startsWith("--config=")) assignment = token.slice("--config=".length);
    else if (token.startsWith("-c") && token.length > 2) assignment = token.slice(2);
    if (assignment === undefined) continue;
    const separator = assignment.indexOf("=");
    if (separator <= 0) continue;
    if (assignment.slice(0, separator).trim() !== "web_search") continue;
    const value = unquote(assignment.slice(separator + 1));
    disabled = value === "disabled" || value === "false";
  }
  return disabled;
};

export const launchArgsDisableWebSearch = (args: string): boolean =>
  launchArgsWebSearchDisabled(args) === true;

const stripTomlComment = (line: string): string => {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote !== undefined) {
      if (character === quote && line[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "#") return line.slice(0, index);
  }
  return line;
};

/**
 * Codex 的 `config.toml`：只有顶层 `web_search` 生效；表头里的同名键属于别的设置。
 * `disabled` 与旧布尔写法 false 都表示关闭，其余值沿用 Codex 默认（可用）。
 */
export const codexConfigDisablesWebSearch = (source: string): boolean => {
  let table = "";
  let disabled = false;
  for (const raw of source.split(/\r?\n/u)) {
    const line = stripTomlComment(raw).trim();
    if (line.length === 0) continue;
    const header = /^\[([^\]]+)\]$/u.exec(line);
    if (header !== null) {
      table = (header[1] ?? "").trim();
      continue;
    }
    if (table !== "") continue;
    const match = /^web_search\s*=\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const value = unquote(match[1] ?? "");
    disabled = value === "disabled" || value === "false";
  }
  return disabled;
};

/** CODEX_HOME/config.toml；读不到（不存在、无权限）按 Codex 默认处理。 */
export const readCodexConfigToml = (homePath: string | undefined): string | undefined => {
  const home =
    homePath !== undefined && homePath.trim().length > 0
      ? expandHome(homePath.trim())
      : process.env.CODEX_HOME !== undefined && process.env.CODEX_HOME.trim().length > 0
        ? expandHome(process.env.CODEX_HOME.trim())
        : NodePath.join(NodeOS.homedir(), ".codex");
  try {
    return NodeFS.readFileSync(NodePath.join(home, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
};

/** codex 实例的 web_search 是否被 config.toml 或 launchArgs 关闭。 */
export const codexWebSearchDisabled = (config: unknown): boolean => {
  const settings = decodeCodexSettings(config ?? {});
  if (Option.isNone(settings)) return false;
  const fromArgs = launchArgsWebSearchDisabled(settings.value.launchArgs);
  if (fromArgs !== undefined) return fromArgs;
  const source = readCodexConfigToml(settings.value.homePath);
  return source !== undefined && codexConfigDisablesWebSearch(source);
};

/**
 * 驱动有联网工具，且实例配置没有把它关掉。ACP Registry 的驱动名统一是 `acpRegistry`，
 * 只有配置确实指向 Claude Code 的 ACP 封装时才有 WebSearch；其他 ACP agent 仍视为无工具。
 */
export const driverSupportsWebSearch = (driver: string, config?: unknown): boolean => {
  if (driver === "acpRegistry") return isClaudeAcpConfig(config);
  return WEB_SEARCH_DRIVERS.has(driver) && (driver !== "codex" || !codexWebSearchDisabled(config));
};

export const isBuiltinWorkflowName = (name: string): boolean => name === DEEP_RESEARCH_NAME;

/** 读取内置脚本原文；单文件可执行版本从 SEA 资源取，其余从模块旁的源文件取。 */
export function readBuiltinDeepResearchSource(): string {
  if (NodeSea.isSea()) return NodeSea.getAsset(DEEP_RESEARCH_ASSET_KEY, "utf8");
  return NodeFS.readFileSync(DEEP_RESEARCH_URL, "utf8");
}

let cachedBuiltin: BuiltinWorkflowSource | undefined;

/**
 * 按名称返回内置脚本；不是内置名时返回 undefined。
 * 读取或预检失败会抛出，调用方决定隐藏命令（菜单）或报错（按名称启动）。
 */
export function builtinWorkflowSource(name: string): BuiltinWorkflowSource | undefined {
  if (!isBuiltinWorkflowName(name)) return undefined;
  if (cachedBuiltin === undefined) {
    const source = readBuiltinDeepResearchSource();
    const prepared = preflight(source, { filename: DEEP_RESEARCH_ASSET_KEY });
    cachedBuiltin = {
      name: prepared.meta.name,
      description: prepared.meta.description,
      source,
      scriptPath: NodeSea.isSea()
        ? DEEP_RESEARCH_ASSET_KEY
        : NodeURL.fileURLToPath(DEEP_RESEARCH_URL),
      meta: prepared.meta,
    };
  }
  return cachedBuiltin;
}
