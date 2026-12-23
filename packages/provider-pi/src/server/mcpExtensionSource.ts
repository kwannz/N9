// 职责：向 N9 服务器暴露 Pi 注入扩展的物化文件名、环境键名与单文件构建产物。
// 边界：扩展逻辑位于 src/extension/；本文件只做常量转出与生成产物绑定，不引入扩展运行依赖。
// 不变量：PI_N9_MCP_EXTENSION_SOURCE 必须等于 scripts/build-pi-extension.ts 的打包结果。

import { PI_N9_EXTENSION_BUNDLE } from "../extension/piN9Extension.generated.ts";

export {
  PI_ANTHROPIC_FAST_MODE_MODELS,
  N9_FULL_ACCESS_SKIPS_MARK,
  PI_FILE_CHANGE_TOOLS,
  PI_N9_COMPACTION_POINT_COMMAND,
  PI_N9_COMPACTION_POINT_STATUS,
  PI_N9_PREPARED_COMPACTION_COMMAND,
  PI_N9_SERVICE_TIER_COMMAND,
  N9_MCP_BEARER_ENV,
  N9_MCP_BROWSER_TOOLS_ENV,
  N9_MCP_URL_ENV,
  N9_PI_MCP_EXTENSION_PATH_ENV,
  N9_PI_RUNTIME_MODE_ENV,
} from "../extension/constants.ts";

export const PI_N9_MCP_EXTENSION_FILENAME = "pi-n9-mcp-extension.ts";

export const PI_N9_MCP_EXTENSION_SOURCE = PI_N9_EXTENSION_BUNDLE;
