// 职责：去掉 Electron 给主进程错误加上的 IPC 包装，还原写给用户的原文。
// 边界：纯字符串处理；不翻译、不分类错误。
// 不变量：只剥离开头的包装与错误类名，正文（含 "[ssh_http:500]" 这类标记）原样保留。

// Electron flattens main-process errors into "Error invoking remote method '…': Tag: text".
export function desktopIpcErrorText(message: string): string {
  return message
    .replace(/^(?:Error:\s*)?Error invoking remote method '[^']*':\s*/u, "")
    .replace(/^\w+Error:\s*/u, "")
    .trim();
}
