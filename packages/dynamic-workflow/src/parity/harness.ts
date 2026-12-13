/**
 * 职责：给 3.7「脚本接口对齐表」的逐行用例提供最小运行夹具。
 * 边界：只包装 preflight/runtime 的公开 API，不引入测试框架断言。
 * 不变量：每个用例使用独立的运行编号，互不共享日志与生命周期。
 */
import {
  runWorkflow,
  type DynamicWorkflowRunOptions,
  type DynamicWorkflowRunResult,
} from "../runtime.ts";

export const PARITY_META = 'export const meta = { name: "parity", description: "parity case" }\n';

export function parityScript(body: string): string {
  return `${PARITY_META}${body}`;
}

export function runParity(
  body: string,
  options: Omit<DynamicWorkflowRunOptions, "script">,
): Promise<DynamicWorkflowRunResult> {
  return runWorkflow({ ...options, script: parityScript(body) });
}

export function echoPort(): {
  readonly calls: string[];
  readonly port: DynamicWorkflowRunOptions["agentPort"];
} {
  const calls: string[] = [];
  return {
    calls,
    port: {
      async agent(request) {
        calls.push(request.prompt);
        return { status: "ok", value: `echo:${request.prompt}` };
      },
    },
  };
}
