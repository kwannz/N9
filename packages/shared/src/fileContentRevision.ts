// 职责：为文件文本生成修订号，供网页端声明"保存可以替换哪一版文本"，供服务端核对磁盘内容。
// 边界：纯函数，前后端共用；不做 I/O，也不处理 BOM（服务端读取时已去掉 BOM）。
// 不变量：两端必须对同一形式的文本（无 BOM）求值；算法变化会让新旧两端互相拒绝保存。

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Names a file's text. Not `crypto.subtle`: a browser on a plain-http remote origin has none. */
export function fileContentRevision(contents: string): string {
  return `${contents.length}:${bytesToHex(sha256(utf8ToBytes(contents)))}`;
}
