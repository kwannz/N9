// 职责：在消息结束时（工具执行前）为一批工具调用做文件写预检，避免 Pi 并行准备时漏判。
// 边界：只处理内置 edit/write 的 path；其它工具原样放行，由 Pi 自己校验参数。
// 不变量：同一批次里同一个真实文件最多放行一次写；每个放行都带规范路径供结果阶段重新快照。

import { T4_TOOL_CONTRACT_REJECTION_REASON, type FileWriteGate } from "./readBeforeEdit.ts";

export interface PlannedToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
}

export type PreflightDecision =
  | { readonly kind: "pass" }
  | { readonly kind: "allow-write"; readonly canonicalPath: string }
  | { readonly kind: "reject-write"; readonly reason: string; readonly canonicalPath?: string };

const isFileWriteTool = (name: string): name is "edit" | "write" =>
  name === "edit" || name === "write";

const pathFromInput = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null || !("path" in input)) return undefined;
  const path = input.path;
  return typeof path === "string" && path.length > 0 ? path : undefined;
};

/**
 * 预检不改任何状态，只调用 gate.admit 读取快照。调用方必须在写批次互斥区内运行它，
 * 并在对应 tool_result 里释放批次。
 */
export async function preflightToolBatch(input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly calls: ReadonlyArray<PlannedToolCall>;
  readonly gate: FileWriteGate;
}): Promise<ReadonlyMap<string, PreflightDecision>> {
  const decisions = new Map<string, PreflightDecision>();
  const planned: Array<{
    readonly toolCallId: string;
    readonly tool: "edit" | "write";
    readonly path: string;
  }> = [];

  for (const call of input.calls) {
    if (!isFileWriteTool(call.toolName)) {
      decisions.set(call.toolCallId, { kind: "pass" });
      continue;
    }
    const path = pathFromInput(call.input);
    if (path === undefined) {
      decisions.set(call.toolCallId, { kind: "pass" });
      continue;
    }
    planned.push({ toolCallId: call.toolCallId, tool: call.toolName, path });
  }

  // 单条调用的路径无法解析（EACCES、NUL、符号链接环等）时只拒绝它自己：
  // 若让异常冒泡，整批决定都会丢失，同批的重复写入会退回逐调用路径而绕过本模块的不变量。
  const admissions = await Promise.all(
    planned.map(async (call) => {
      try {
        const admission = await input.gate.admit({
          sessionId: input.sessionId,
          tool: call.tool,
          path: call.path,
          cwd: input.cwd,
        });
        return { call, admission };
      } catch {
        return { call, admission: undefined };
      }
    }),
  );

  const claimed = new Set<string>();
  for (const { call, admission } of admissions) {
    if (admission === undefined) {
      // 无法证明路径落在哪里，按 fail closed 拒绝该调用，其余决定的裁决保持不变。
      decisions.set(call.toolCallId, {
        kind: "reject-write",
        reason: T4_TOOL_CONTRACT_REJECTION_REASON,
      });
      continue;
    }
    if (claimed.has(admission.canonicalPath)) {
      // 同一批次对同一文件的第二次写会在第一次写入后基于旧快照执行；要求重读更安全。
      decisions.set(call.toolCallId, {
        kind: "reject-write",
        reason: T4_TOOL_CONTRACT_REJECTION_REASON,
        canonicalPath: admission.canonicalPath,
      });
      continue;
    }
    claimed.add(admission.canonicalPath);
    if (admission.admission === "reject") {
      decisions.set(call.toolCallId, {
        kind: "reject-write",
        reason: admission.reason,
        canonicalPath: admission.canonicalPath,
      });
    } else {
      decisions.set(call.toolCallId, {
        kind: "allow-write",
        canonicalPath: admission.canonicalPath,
      });
    }
  }
  return decisions;
}
