// oxlint-disable effecttsgo/node-builtin-import -- harness-core tools run inside the Pi process, where Effect is not available.
// 职责：工具结果预算：按共享 token 估算把上下文窗口换成字节预算，超长原文只落到状态目录。
// 边界：不读取 Pi 模型信息；预算值由绑定层按上下文窗口传给本模块；绝不写系统临时目录。
// 不变量：返回文本 UTF-8 字节数不超过 maxBytes 且极小预算仍保留截断提示；溢出文件与原文逐字节相等。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { utf8ByteLength } from "../../../shared/src/tokenEstimate.ts";

/** 模型窗口未知时的单条结果预算，与 Pi 默认的 50KB 截断对齐。 */
export const DEFAULT_TOOL_RESULT_BUDGET_BYTES = 50 * 1024;

const MIN_RESULT_BUDGET_BYTES = 8 * 1024;
const MAX_RESULT_BUDGET_BYTES = 64 * 1024;
const WINDOW_SHARE = 0.3;
/** 共享估算器对非 ASCII 按 2 字节/token 计保守权重；字节预算按此上限换算，保证 CJK 不越 token 预算。 */
const BYTES_PER_TOKEN = 2;
const T4_TOOL_RESULT_SPILL_DIRECTORY = "tool-results";

/** 单条工具结果的预算：窗口 token 的 30% 按共享估算换算成字节，钳在 8–64 KiB；窗口未知时用默认值。 */
export function toolResultBudgetBytes(contextWindow: number | undefined): number {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return DEFAULT_TOOL_RESULT_BUDGET_BYTES;
  }
  return Math.min(
    MAX_RESULT_BUDGET_BYTES,
    Math.max(MIN_RESULT_BUDGET_BYTES, Math.floor(contextWindow * WINDOW_SHARE * BYTES_PER_TOKEN)),
  );
}

const byteLength = (text: string): number => Number(utf8ByteLength(text));

export interface ToolResultSpillIo {
  makeDirectory(path: string): Promise<void>;
  writeFile(path: string, contents: string): Promise<void>;
}

const nodeToolResultSpillIo: ToolResultSpillIo = {
  makeDirectory: async (path) => {
    await NodeFSP.mkdir(path, { recursive: true });
  },
  writeFile: async (path, contents) => {
    try {
      // 内容寻址的文件名让并发写入幂等；wx 避免覆盖别人的不同内容。
      await NodeFSP.writeFile(path, contents, { flag: "wx" });
    } catch (error) {
      if (!isExistingFile(error)) throw error;
      // 同名文件可能来自并发写到一半或磁盘损坏；必须逐字节核对后才能当作完整原文交付。
      const existing = await NodeFSP.readFile(path, "utf8");
      if (existing !== contents) {
        throw new Error("Refusing to reuse a corrupted tool result spill file.", { cause: error });
      }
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
  if (input.maxBytes === Number.POSITIVE_INFINITY) {
    return { text: input.text, truncated: false };
  }
  const requestedMaxBytes = Number.isFinite(input.maxBytes)
    ? Math.floor(input.maxBytes)
    : Number.NaN;
  const validBudget = requestedMaxBytes > 0;
  // NaN/<=0 的预算无法容纳任何正文，但仍必须返回可识别的截断提示而不是空串；
  // 这类无效预算也不应真的去写溢出文件。
  const maxBytes = validBudget ? requestedMaxBytes : MINIMAL_OVERFLOW_NOTICE.length;
  if (byteLength(input.text) <= maxBytes) {
    return { text: input.text, truncated: false };
  }

  const totalLines = countLines(input.text);
  const stateDir = input.stateDir?.trim();
  let spillPath: string | undefined;
  if (validBudget && stateDir !== undefined && stateDir.length > 0) {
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
    text: truncateWithNotice(input.text, maxBytes, totalLines, spillPath),
    truncated: true,
    ...(spillPath === undefined ? {} : { spillPath }),
  };
}

const MINIMAL_OVERFLOW_NOTICE = "[truncated]";

function compactOverflowNotice(totalLines: number, spillPath: string | undefined): string {
  return spillPath === undefined
    ? `[truncated: ${totalLines} lines]`
    : `[truncated: ${totalLines} lines; ${spillPath}]`;
}

function noticeWithBody(text: string, maxBytes: number, notice: string): string | undefined {
  const noticeBytes = byteLength(notice);
  if (noticeBytes > maxBytes) return undefined;
  const bodyBudget = maxBytes - noticeBytes - (maxBytes > noticeBytes ? 1 : 0);
  if (bodyBudget <= 0) return notice;
  const head = truncateUtf8(text, bodyBudget);
  return head.length === 0 ? notice : `${head}\n${notice}`;
}

function truncateWithNotice(
  text: string,
  maxBytes: number,
  totalLines: number,
  spillPath: string | undefined,
): string {
  const minimalNotice = truncateUtf8(MINIMAL_OVERFLOW_NOTICE, Math.max(0, maxBytes));
  if (byteLength(minimalNotice) < MINIMAL_OVERFLOW_NOTICE.length) return minimalNotice;
  const placeholder = toolResultOverflowNotice({
    totalLines,
    headLines: totalLines,
    spillPath,
  });
  const noticeBudget = byteLength(placeholder) + 2;
  if (maxBytes <= noticeBudget) {
    const compact = compactOverflowNotice(totalLines, spillPath);
    const fitted =
      noticeWithBody(text, maxBytes, compact) ??
      noticeWithBody(text, maxBytes, MINIMAL_OVERFLOW_NOTICE) ??
      minimalNotice;
    return fitted;
  }

  let bodyBudget = maxBytes - noticeBudget;
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = truncateUtf8(text, Math.floor(bodyBudget * 0.7));
    const tail = truncateUtf8FromEnd(text, bodyBudget - byteLength(head));
    const headLines = countLines(head);
    const tailLines = countLines(tail);
    // 头尾重叠时只保留头部，避免同一段内容出现两次。
    const overlaps = byteLength(head) + byteLength(tail) >= byteLength(text);
    const keepTail = !overlaps && tail.length > 0;
    const notice = toolResultOverflowNotice({
      totalLines,
      headLines,
      ...(keepTail ? { tailStartLine: Math.max(headLines + 1, totalLines - tailLines + 1) } : {}),
      spillPath,
    });
    const headPart = head.length === 0 ? "" : `${head}\n`;
    const visible = keepTail ? `${headPart}${notice}\n${tail}` : `${headPart}${notice}`;
    const overflow = byteLength(visible) - maxBytes;
    if (overflow <= 0) return visible;
    bodyBudget = Math.max(0, bodyBudget - overflow);
  }
  return (
    noticeWithBody(text, maxBytes, placeholder) ??
    noticeWithBody(text, maxBytes, compactOverflowNotice(totalLines, spillPath)) ??
    noticeWithBody(text, maxBytes, MINIMAL_OVERFLOW_NOTICE) ??
    minimalNotice
  );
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
  if (byteLength(text) <= maxBytes) return text;
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function truncateUtf8FromEnd(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (byteLength(text) <= maxBytes) return text;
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
