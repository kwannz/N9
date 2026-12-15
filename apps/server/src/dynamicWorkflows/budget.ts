/**
 * 职责：把发起线程提示词里的「+500k」式预算指令解析成一次运行的 token 上限。
 * 边界：只做纯文本解析与提示文案；预算记账在 packages/dynamic-workflow 的运行时里。
 * 不变量：没有指令时返回 null（budget.total 为 null）；只认人类消息；上限夹在安全范围内。
 */
import type { OrchestrationV2ConversationMessage } from "@n9tools/contracts";

/** 单次运行允许声明的最大预算，避免一条指令把线程锁死在不可能完成的任务上。 */
const MAX_BUDGET_TOKENS = 10_000_000;

const BUDGET_INSTRUCTION = /(?:^|[^\w.+])\+(\d+(?:\.\d+)?)\s?([kmb])?\b/gi;

const MULTIPLIERS: Record<string, number> = { k: 1_000, m: 1_000_000, b: 1_000_000_000 };

/** 无单位时也接受的裸 token 数下限；`+1 同意` 之类的普通语气词不算指令。 */
const MIN_BARE_BUDGET_TOKENS = 10_000;

/** 小额的裸数字只有在正文明确提到 token/budget/预算时才算指令。 */
const BUDGET_KEYWORD = /\b(?:tokens?|budget)\b|预算/iu;

/** `+500k`、`+1.5m`、`+200000` 都算；取文本里最后一个指令，便于用户改写。 */
export const parseBudgetInstruction = (text: string): number | null => {
  let total: number | null = null;
  for (const match of text.matchAll(BUDGET_INSTRUCTION)) {
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const multiplier = match[2] === undefined ? 1 : (MULTIPLIERS[match[2].toLowerCase()] ?? 1);
    const tokens = Math.floor(amount * multiplier);
    const bareSmall =
      match[2] === undefined && tokens < MIN_BARE_BUDGET_TOKENS && !BUDGET_KEYWORD.test(text);
    if (tokens <= 0 || bareSmall) continue;
    total = Math.min(tokens, MAX_BUDGET_TOKENS);
  }
  return total;
};

/** 只看人类写下的用户消息；agent 投递的文本不产生预算。 */
export const budgetTotalForMessages = (
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "role" | "text" | "createdBy">>,
): number | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== "user" || message.createdBy !== "user") continue;
    const total = parseBudgetInstruction(message.text);
    if (total !== null) return total;
  }
  return null;
};

// 与运行时 `packages/dynamic-workflow/src/runtime.ts` 的 budgetNotAppliedMessage 保持同一文案：
// 运行时把 budget.total 改成 null 时会经 onLog 送出这句，服务端据此去重末尾提示。
export const budgetNotAppliedNote = (total: number): string =>
  `The provider did not report token usage, so the +${total} token budget from the prompt does not apply to this run.`;

const UNSETTLED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export type BudgetScanMessage = Pick<
  OrchestrationV2ConversationMessage,
  "role" | "text" | "createdBy"
> & {
  readonly runId?: string | null | undefined;
};

export type BudgetScanRun = {
  readonly id: string;
  readonly status: string;
};

/**
 * Scans the newest unsettled group of human user messages for a valid `+N` declaration.
 * A terminal (or missing, once runs are loaded) run marks the settled boundary and stops the
 * scan so an old request's budget never leaks into a later turn.
 */
export const budgetTotalForUnsettledMessages = (
  messages: ReadonlyArray<BudgetScanMessage>,
  runs?: ReadonlyArray<BudgetScanRun>,
): number | null => {
  const statusById =
    runs === undefined || runs.length === 0
      ? undefined
      : new Map(runs.map((run) => [run.id, run.status]));
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role !== "user") {
      if (message.role === "assistant" || message.role === "system") {
        if (statusById === undefined) return null;
        const runId = (message as { readonly runId?: string | null }).runId;
        if (runId === undefined || runId === null) return null;
        const status = statusById.get(runId);
        if (status === undefined || !UNSETTLED_RUN_STATUSES.has(status)) return null;
      }
      continue;
    }
    if (message.createdBy !== "user") continue;
    if (statusById !== undefined) {
      // 旧消息可能没有 runId；在已加载 run 时无法证明它仍属于当前未结算回合，按结算边界失败关闭。
      if (message.runId === undefined || message.runId === null) return null;
      const status = statusById.get(message.runId);
      if (status === undefined || !UNSETTLED_RUN_STATUSES.has(status)) return null;
    }
    const total = parseBudgetInstruction(message.text);
    if (total !== null) return total;
  }
  return null;
};
