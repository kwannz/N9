// 职责：把线程与项目里服务端才知道的字段补进流程启动载荷（项目、模式上限、分支、已批准脚本）。
// 边界：纯函数，不查库；调用方负责读出线程壳与项目壳。
// 不变量：非 process- 流程与读不到线程壳时原样返回；脚本门禁按 id "test" 找测试脚本，缺省用图标补别名。

export interface ProcessStartShell {
  readonly projectId: string;
  readonly runtimeMode: string;
  readonly branch: string | null;
}

export interface ProcessStartProject {
  readonly scripts: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly icon: string;
  }>;
}

export interface ProcessStartInput {
  readonly workflow: string;
  readonly payload: unknown;
  readonly idempotencyKey: string;
}

/**
 * 客户端只带 `thread.threadId`；其余字段从这里补齐，避免每个宿主重复拼装。
 */
export const withProcessStartFields = <I extends ProcessStartInput>(
  input: I,
  shell: ProcessStartShell | null,
  project: ProcessStartProject | null,
): I => {
  if (!input.workflow.startsWith("process-") || shell === null) return input;
  const payload = input.payload as { readonly thread?: { readonly threadId?: unknown } };
  if (typeof payload.thread?.threadId !== "string") return input;
  const approvedScripts = (project?.scripts ?? []).map((script) => ({
    id: script.id,
    command: script.command,
  }));
  if (!approvedScripts.some((script) => script.id === "test")) {
    const testScript = project?.scripts.find((script) => script.icon === "test");
    if (testScript !== undefined) {
      approvedScripts.push({ id: "test", command: testScript.command });
    }
  }
  return {
    ...input,
    payload: {
      ...(payload as object),
      project: shell.projectId,
      runtimeMode: shell.runtimeMode,
      baseRef: shell.branch ?? "HEAD",
      ...(approvedScripts.length === 0 ? {} : { approvedScripts }),
    },
  };
};
