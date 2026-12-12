// 职责：线程时间线里的回合结束验收门禁状态行，显示通过/失败/跳过与已用尝试次数。
// 边界：只读 command_execution 回合项；标题由服务端生成（保持英文），组件本身不新增用户文案。
// 核心不变量：标题前缀与尝试格式不匹配时返回 null，不误判普通命令行；数字仅作计数展示。

import type { OrchestrationV2TurnItem } from "@t4tools/contracts";
import {
  CheckIcon,
  CircleSlashIcon,
  LoaderCircleIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

/** Mirrors the server's gate item titles; keep the two strings in step. */
const GATE_TITLE = "Acceptance gate";
const ATTEMPT_TITLE = /^Acceptance gate · attempt (\d+) of (\d+)$/;
const RESULT_TITLE = /^Acceptance gate (passed|failed|skipped)(?: · attempt (\d+) of (\d+))?$/;

export type TurnEndGateStatusKind = "passed" | "failed" | "skipped" | "running";

export interface TurnEndGateStatus {
  readonly kind: TurnEndGateStatusKind;
  readonly attempt: number | null;
  readonly budget: number | null;
}

export function turnEndGateStatus(item: OrchestrationV2TurnItem): TurnEndGateStatus | null {
  if (item.type !== "command_execution" || item.title === null) return null;
  const title = item.title;
  if (!title.startsWith(GATE_TITLE)) return null;
  const running = ATTEMPT_TITLE.exec(title);
  if (running !== null) {
    return {
      kind: item.status === "running" ? "running" : item.status === "completed" ? "passed" : "failed",
      attempt: Number(running[1]),
      budget: Number(running[2]),
    };
  }
  const result = RESULT_TITLE.exec(title);
  if (result === null) return null;
  const kind = result[1] as "passed" | "failed" | "skipped";
  return {
    kind,
    attempt: result[2] === undefined ? null : Number(result[2]),
    budget: result[3] === undefined ? null : Number(result[3]),
  };
}

const TONE: Record<TurnEndGateStatusKind, string> = {
  passed: "text-emerald-600 dark:text-emerald-400",
  failed: "text-destructive",
  skipped: "text-muted-foreground",
  running: "text-muted-foreground",
};

const ICON: Record<TurnEndGateStatusKind, LucideIcon> = {
  passed: CheckIcon,
  failed: XIcon,
  skipped: CircleSlashIcon,
  running: LoaderCircleIcon,
};

/** Rendered by the timeline for gate command rows; the server's title is the only text. */
export function TurnEndGateStatusRow(props: { readonly item: OrchestrationV2TurnItem }) {
  const status = turnEndGateStatus(props.item);
  if (status === null) return null;
  const Icon = ICON[status.kind];
  return (
    <div
      data-v2-item-type="command_execution"
      data-turn-end-gate={status.kind}
      className={cn("flex min-w-0 items-center gap-2 text-xs", TONE[status.kind])}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" strokeWidth={2} />
      <span className="truncate">{props.item.title}</span>
      {status.attempt !== null && status.budget !== null ? (
        <span className="shrink-0 tabular-nums">
          {status.attempt}/{status.budget}
        </span>
      ) : null}
      {props.item.type === "command_execution" && props.item.exitCode !== undefined ? (
        <span className="shrink-0 tabular-nums">{props.item.exitCode}</span>
      ) : null}
    </div>
  );
}
