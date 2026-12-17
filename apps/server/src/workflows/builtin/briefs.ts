// 职责：内置 workflow 代理步骤的指令原文，供 builtin 定义引用并登记进模型可见面快照。
// 边界：只放给模型看的文本；不得写入密钥、机器路径或运行时数据。
// 不变量：文本变化属于模型可见面变化，必须走快照对比与对应评测（D10）。
export const CONTINUE_THREAD_BRIEF =
  "Continue the work in this thread. When you are done, call `n9_submit_output` with a JSON object whose `summary` says what you did.";
