/**
 * 职责：决定一次动态 workflow 运行前是否要弹出审批卡，与 3.7 行为表的「何时询问」一致。
 * 边界：纯函数，不读数据库也不启动运行；调用方负责把结果与记住的许可落表。
 * 不变量：Full access 永不询问；Auto 在 Ultracode 关闭时只问第一次（同项目、名称、脚本摘要），
 *           开启时常设许可直接放行；Supervised 与 Auto-accept edits 每次都问，即使此前选过「始终」。
 */
import type { RuntimeMode } from "@t4tools/contracts";

export const LARGE_RUN_AGENT_THRESHOLD = 25;
export const LARGE_RUN_TOKEN_THRESHOLD = 1_500_000;

export interface ApprovalPolicyInput {
  readonly runtimeMode: RuntimeMode;
  /** 同项目、名称、脚本摘要的「始终」许可已经存在。 */
  readonly remembered: boolean;
  /** 线程的 Ultracode 常设许可：P77-2 让 Auto 模式免掉首次确认，其余模式不变。 */
  readonly ultracode: boolean;
}

/** `ask` 表示启动前需要一张审批卡；`allow` 表示直接运行。 */
export const approvalPolicy = (input: ApprovalPolicyInput): "ask" | "allow" => {
  switch (input.runtimeMode) {
    case "full-access":
      return "allow";
    case "auto":
      return input.remembered || input.ultracode ? "allow" : "ask";
    case "approval-required":
    case "auto-accept-edits":
      return "ask";
  }
};

/** 只提示、不拦截的大型运行提醒。 */
export const isLargeRun = (input: {
  readonly estimatedAgents?: number;
  readonly estimatedTokens?: number;
}): boolean =>
  (input.estimatedAgents ?? 0) > LARGE_RUN_AGENT_THRESHOLD ||
  (input.estimatedTokens ?? 0) > LARGE_RUN_TOKEN_THRESHOLD;

/** P77-2：Ultracode 开启时（常设许可）不再显示大型运行提醒；审批仍按运行模式走。 */
export const largeRunReminder = (input: {
  readonly estimatedAgents?: number;
  readonly estimatedTokens?: number;
  readonly ultracode: boolean;
}): boolean => !input.ultracode && isLargeRun(input);
