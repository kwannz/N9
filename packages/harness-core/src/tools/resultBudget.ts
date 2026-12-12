// oxlint-disable effecttsgo/node-builtin-import -- harness-core tools run inside the Pi process, where Effect is not available.
// 职责：工具结果预算：模型可见文本按字节限流，超长原文只落到状态目录并按行号指回。
// 边界：不读取 Pi 模型信息；预算值由绑定层按上下文窗口传给本模块。
// 不变量：返回文本的 UTF-8 字节数不超过 maxBytes；溢出文件内容与原文逐字节相等；绝不写系统临时目录。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** 模型窗口未知时的单条结果预算，与 Pi 默认的 50KB 截断对齐。 */
export const DEFAULT_TOOL_RESULT_BUDGET_BYTES = 50 * 1024;

const MIN_RESULT_BUDGET_BYTES = 8 * 1024;
const MAX_RESULT_BUDGET_BYTES = 64 * 1024;
const WINDOW_SHARE = 0.3;
export const T4_TOOL_RESULT_SPILL_DIRECTORY = "tool-results";

/** 单条工具结果的预算：窗口的 30%，钳在 8–64 KiB；窗口未知时用默认值。 */
export function toolResultBudgetBytes(contextWindow: number | undefined): number {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return DEFAULT_TOOL_RESULT_BUDGET_BYTES;
  }
  return Math.min(
    MAX_RESULT_BUDGET_BYTES,
    Math.max(MIN_RESULT_BUDGET_BYTES, Math.floor(contextWindow * WINDOW_SHARE)),
  );
}

export interface ToolResultSpillIo {
  makeDirectory(path: string): Promise<void>;
  writeFile(path: string, contents: string): Promise<void>;
}

export const nodeToolResultSpillIo: ToolResultSpillIo = {
  makeDirectory: async (path) => {
    await NodeFSP.mkdir(path, { recursive: true });
  },
  writeFile: async (path, contents) => {
    try {
      // 内容寻址的文件名让并发写入幂等；wx 避免覆盖别人的不同内容。
      await NodeFSP.writeFile(path, contents, { flag: "wx" });
    } catch (error) {
      if (!isExistingFile(error)) throw error;
    }
  },
};

const isExistingFile = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";

export interface ToolResultBudgetInput {
  readonly text: string;
  readonly maxBytes: number;
  readonly stateDir: string | undefined;
  /** 调用标识，只用于溢出文件名；会被净化为安全字符。 */
  readonly fileStem: string;
  readonly io?: ToolResultSpillIo;
}

export interface ToolResultBudgetOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly spillPath?: string;
}

interface OverflowNoticeInput {
  readonly totalLines: number;
  readonly headLines: number;
  /** 保留尾部时尾段的首行行号；省略表示只保留头部。 */
  readonly tailStartLine?: number | undefined;
  readonly spillPath: string | undefined;
}

/** 模型可见的截断提示；与拒绝文案一起登记进模型可见面快照。 */
export function toolResultOverflowNotice(input: OverflowNoticeInput): string {
  const ranges: Array<string> = [];
  if (input.headLines > 0) ranges.push(`1-${input.headLines}`);
  if (
    input.tailStartLine !== undefined &&
    input.tailStartLine > input.headLines &&
    input.tailStartLine <= input.totalLines
  ) {
    ranges.push(`${input.tailStartLine}-${input.totalLines}`);
  }
  const shown = ranges.length > 0 ? `lines ${ranges.join(" and ")}` : `lines 1-${input.totalLines}`;
  const saved =
    input.spillPath === undefined
      ? "full output not saved"
      : `full output saved to ${input.spillPath}`;
  return `[t4 tool result truncated: showing ${shown} of ${input.totalLines}; ${saved}]`;
}

export async function applyToolResultBudget(
  input: ToolResultBudgetInput,
): Promise<ToolResultBudgetOutput> {
  if (Buffer.byteLength(input.text, "utf8") <= input.maxBytes) {
    return { text: input.text, truncated: false };
  }

  const totalLines = countLines(input.text);
  const stateDir = input.stateDir?.trim();
  let spillPath: string | undefined;
  if (stateDir !== undefined && stateDir.length > 0) {
    const directory = NodePath.join(stateDir, T4_TOOL_RESULT_SPILL_DIRECTORY);
    const fileName = `${safeFileStem(input.fileStem)}-${contentHash(input.text).slice(0, 16)}.txt`;
    const candidate = NodePath.join(directory, fileName);
    const io = input.io ?? nodeToolResultSpillIo;
    try {
      await io.makeDirectory(directory);
      await io.writeFile(candidate, input.text);
      spillPath = candidate;
    } catch {
      // 溢出落盘失败时仍按预算截断；绝不以系统临时目录兜底。
      spillPath = undefined;
    }
  }

  return {
    text: truncateWithNotice(input.text, input.maxBytes, totalLines, spillPath),
    truncated: true,
    ...(spillPath === undefined ? {} : { spillPath }),
  };
}

function truncateWithNotice(
  text: string,
  maxBytes: number,
  totalLines: number,
  spillPath: string | undefined,
): string {
  const placeholder = toolResultOverflowNotice({
    totalLines,
    headLines: totalLines,
    spillPath,
  });
  const noticeBudget = Buffer.byteLength(placeholder, "utf8") + 2;
  if (maxBytes <= noticeBudget) return truncateUtf8(text, Math.max(0, maxBytes));

  let bodyBudget = maxBytes - noticeBudget;
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = truncateUtf8(text, Math.floor(bodyBudget * 0.7));
    const tail = truncateUtf8FromEnd(text, bodyBudget - Buffer.byteLength(head, "utf8"));
    const headLines = countLines(head);
    const tailLines = countLines(tail);
    // 头尾重叠时只保留头部，避免同一段内容出现两次。
    const overlaps =
      Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8") >=
      Buffer.byteLength(text, "utf8");
    const keepTail = !overlaps && tail.length > 0;
    const notice = toolResultOverflowNotice({
      totalLines,
      headLines,
      ...(keepTail ? { tailStartLine: Math.max(headLines + 1, totalLines - tailLines + 1) } : {}),
      spillPath,
    });
    const headPart = head.length === 0 ? "" : `${head}\n`;
    const visible = keepTail ? `${headPart}${notice}\n${tail}` : `${headPart}${notice}`;
    const overflow = Buffer.byteLength(visible, "utf8") - maxBytes;
    if (overflow <= 0) return visible;
    bodyBudget = Math.max(0, bodyBudget - overflow);
  }
  return truncateUtf8(text, Math.floor(maxBytes * 0.8));
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return lines;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return text;
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function truncateUtf8FromEnd(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return text;
  let start = bytes.byteLength - Math.max(0, Math.floor(maxBytes));
  while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}

function contentHash(text: string): string {
  return NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function safeFileStem(stem: string): string {
  const safe = stem.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^[._]+/u, "");
  return (safe.length === 0 ? "result" : safe).slice(0, 80);
}
