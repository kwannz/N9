/**
 * 职责：读取随产品发布的内置动态 workflow 脚本，并提供「线程 provider 是否有联网搜索工具」的能力门控。
 * 边界：只做资源读取与静态预检，不启动运行；能力名单按仓储里的适配器证据保守登记，未列出的驱动默认不可见。
 * 不变量：按名称启动内置脚本时服务层再检查一次能力，失败关闭；内置名优先于用户同名保存命令。
 */
// oxlint-disable effecttsgo/node-builtin-import -- 内置脚本是随产物发布的文本资源，需要同步读取与 SEA 资源接口
import * as NodeFS from "node:fs";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { preflight, type PreflightResult } from "@t4tools/dynamic-workflow/preflight";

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
 * 适配器确实把联网搜索做成工具的驱动：codex、opencode、antigravity、muse。
 * Claude 线程用原生 workflow（D14），其余驱动在仓储里没有证据，一律隐藏。
 */
const WEB_SEARCH_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "opencode",
  "antigravity",
  "muse",
]);

export const driverSupportsWebSearch = (driver: string): boolean => WEB_SEARCH_DRIVERS.has(driver);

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
