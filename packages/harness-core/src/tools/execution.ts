// 职责：工具并发契约：只读工具并行、写批次全局串行，并以消息结束作为批次屏障。
// 边界：纯调度，不认识 Pi；绑定层在 message_end 开批次、tool_result 完成调用。
// 不变量：任意时刻至多一个写批次在途；写批次按到达顺序启动；只读批次从不排队。

export type ToolConcurrencyClass = "read-only" | "serial";

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

/**
 * 未知工具按串行处理，宁可多等也不让并发副作用互相覆盖；bash/powershell 永远是串行类。
 */
export function toolConcurrencyClass(toolName: string): ToolConcurrencyClass {
  return READ_ONLY_TOOLS.has(toolName) ? "read-only" : "serial";
}

export function batchContainsSerialTool(toolNames: ReadonlyArray<string>): boolean {
  return toolNames.some((toolName) => toolConcurrencyClass(toolName) === "serial");
}

export interface ToolBatchHandle {
  /** 批次里是否含副作用工具；只读批次为 false。 */
  readonly serial: boolean;
  /** 幂等；最后一个调用结果到达或回合终止时调用。 */
  complete(): void;
}

const COMPLETED_READ_BATCH: ToolBatchHandle = { serial: false, complete: () => undefined };

/**
 * 写批次互斥队列。只读批次直接放行；写批次 sleep 在前一个写批次之后，
 * 保证跨会话的“校验 + 写入”窗口不重叠。
 */
export class WriteBatchScheduler {
  private tail: Promise<void> = Promise.resolve();
  private active = 0;

  get activeWriteBatches(): number {
    return this.active;
  }

  async beginBatch(toolNames: ReadonlyArray<string>): Promise<ToolBatchHandle> {
    if (!batchContainsSerialTool(toolNames)) return COMPLETED_READ_BATCH;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;

    this.active += 1;
    let completed = false;
    return {
      serial: true,
      complete: () => {
        if (completed) return;
        completed = true;
        this.active -= 1;
        release();
      },
    };
  }
}
