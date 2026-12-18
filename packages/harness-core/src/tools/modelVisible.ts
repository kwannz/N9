// 职责：汇总工具契约新增的模型可见文本，供 modelVisibleSurface 注册与快照。
// 边界：只拼接本模块的真实常量与固定样例，不含时间、随机值或机器路径。
// 不变量：拒绝文案与溢出提示逐字来自工具契约，快照两次导出逐字节一致。

import { N9_TOOL_CONTRACT_REJECTION_REASON } from "./readBeforeEdit.ts";
import { toolResultOverflowNotice } from "./resultBudget.ts";

export function toolContractModelVisibleText(): string {
  return [
    N9_TOOL_CONTRACT_REJECTION_REASON,
    toolResultOverflowNotice({
      totalLines: 400,
      headLines: 40,
      tailStartLine: 380,
      spillPath: "/state/n9-harness/tool-results/example-0123456789abcdef.txt",
    }),
    toolResultOverflowNotice({ totalLines: 400, headLines: 40, spillPath: undefined }),
  ].join("\n");
}
