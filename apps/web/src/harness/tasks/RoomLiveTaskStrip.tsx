// 职责：群聊顶部活体任务/决策汇总条：展示活跃任务与待拍板决策计数，支持一键打开右侧 harness:room-tasks 面板，并在仅有 1 条 open 决策且空间允许时支持内联快速答复。
// 边界：只读当前房间账本快照并允许对单条 open 决策内联答复；不修改核心壳层或房间时间线。
// 不变量：无任务且无决策时保持极轻一行入口；无持续重绘 CSS 动画与 backdrop-filter；切换房间与切换决策均严格隔离展开态与草稿。
import type { EnvironmentId, RoomId, RoomMember } from "@n9tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, ChevronDownIcon, ChevronUpIcon, ListTodoIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  RoomDecisionCard,
  type RoomDecisionAnswerPayload,
  type RoomDecisionAnswerResult,
} from "./RoomDecisionCard";
import { HUMAN_LEDGER_MEMBER_ID } from "./roomTaskLedger.logic";
import { useRoomTaskLedger } from "./useRoomTaskLedger";

function resolveMemberName(
  members: ReadonlyArray<RoomMember> | undefined,
  memberId: string | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (memberId === null) return null;
  if (memberId === HUMAN_LEDGER_MEMBER_ID) return gt`You`;
  const matched = members?.find(
    (member) => member.memberId === memberId || member.instanceId === memberId,
  );
  return matched?.name ?? memberId;
}

export function RoomLiveTaskStrip(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly archived: boolean;
  readonly compact?: boolean | undefined;
  readonly members?: ReadonlyArray<RoomMember> | undefined;
  readonly refreshSignal?: string | number | undefined;
  readonly panelOpen?: boolean | undefined;
  readonly onOpenPanel: (focus?: "decisions" | "tasks") => void;
}) {
  const gt = useGT();
  const ledger = useRoomTaskLedger({
    environmentId: props.environmentId,
    roomId: props.roomId,
    archived: props.archived,
    includeEvents: false,
    refreshSignal: props.refreshSignal,
  });

  const scopeKey = `${props.environmentId}\u0000${props.roomId}`;
  const [expandedScope, setExpandedScope] = useState<string | null>(null);
  const inlineDecisionExpanded = expandedScope === scopeKey;

  const { summary, openDecisions, tasks } = ledger;
  const hasActivity = summary.totalTasks > 0 || summary.openDecisions > 0;
  const singleOpenDecision =
    !props.compact && openDecisions.length === 1 ? (openDecisions[0] ?? null) : null;

  const handleInlineAnswer = async (
    payload: RoomDecisionAnswerPayload,
  ): Promise<RoomDecisionAnswerResult> => {
    const result = await ledger.answerDecision(payload, { recordMutationError: false });
    if (result.ok) {
      setExpandedScope(null);
    }
    return { ok: result.ok, error: result.error };
  };

  if (!hasActivity) {
    return (
      <div
        data-testid="room-live-task-strip"
        data-state="empty"
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-muted/25 px-2.5 py-1 text-xs"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <ListTodoIcon className="size-3.5 shrink-0" aria-hidden />
          <span>
            <T>No tasks or pending decisions yet.</T>
          </span>
        </div>
        <Button
          size="compact"
          variant={props.panelOpen ? "secondary" : "ghost"}
          onClick={() => props.onOpenPanel("tasks")}
        >
          <T>Tasks & Decisions</T>
        </Button>
      </div>
    );
  }

  const singleLinkedTask =
    singleOpenDecision?.taskId !== null && singleOpenDecision?.taskId !== undefined
      ? (tasks.find((task) => task.taskId === singleOpenDecision.taskId) ?? null)
      : null;

  const openTarget: "decisions" | "tasks" = summary.openDecisions > 0 ? "decisions" : "tasks";
  const inlineDisabledReason = props.archived
    ? gt`Restore this room to answer decisions.`
    : ledger.isReadOnly
      ? gt`This connection has read-only access to the room task ledger.`
      : undefined;

  return (
    <div
      data-testid="room-live-task-strip"
      data-state="active"
      className="flex min-w-0 flex-col gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <ListTodoIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          {summary.openDecisions > 0 ? (
            <button
              type="button"
              data-testid="room-live-strip-decisions-trigger"
              className="inline-flex cursor-pointer items-center gap-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => props.onOpenPanel("decisions")}
            >
              <Badge variant="warning" size="sm">
                <T>
                  Needs you <Var>{summary.openDecisions}</Var>
                </T>
              </Badge>
            </button>
          ) : null}
          {summary.activeTasks > 0 ? (
            <Badge variant="info" size="sm">
              {gt`${plural(
                { count: summary.activeTasks },
                {
                  one: part`${{ count: summary.activeTasks }} active task`,
                  other: part`${{ count: summary.activeTasks }} active tasks`,
                },
              )}`}
            </Badge>
          ) : null}
          {summary.workingTasks > 0 ? (
            <span className="text-muted-foreground">
              <T>
                In progress <Var>{summary.workingTasks}</Var>
              </T>
            </span>
          ) : null}
          {summary.blockedTasks > 0 ? (
            <Badge variant="error" size="sm">
              <AlertTriangleIcon aria-hidden />
              <T>
                Blocked <Var>{summary.blockedTasks}</Var>
              </T>
            </Badge>
          ) : null}
          {summary.activeTasks === 0 && summary.doneTasks > 0 ? (
            <Badge variant="success" size="sm">
              <T>
                Completed <Var>{summary.doneTasks}</Var>
              </T>
            </Badge>
          ) : summary.activeTasks === 0 && summary.completedTasks > 0 ? (
            <Badge variant="secondary" size="sm">
              <T>
                Closed <Var>{summary.completedTasks}</Var>
              </T>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {singleOpenDecision !== null ? (
            <Button
              size="compact"
              variant="outline"
              aria-expanded={inlineDecisionExpanded}
              onClick={() =>
                setExpandedScope((current) => (current === scopeKey ? null : scopeKey))
              }
            >
              {inlineDecisionExpanded ? (
                <>
                  <ChevronUpIcon aria-hidden />
                  <T>Hide</T>
                </>
              ) : (
                <>
                  <ChevronDownIcon aria-hidden />
                  <T>Answer now</T>
                </>
              )}
            </Button>
          ) : null}
          <Button
            size="compact"
            variant={props.panelOpen ? "secondary" : "outline"}
            onClick={() => props.onOpenPanel(openTarget)}
          >
            <T>Open ledger</T>
          </Button>
        </div>
      </div>

      {singleOpenDecision !== null && inlineDecisionExpanded ? (
        <RoomDecisionCard
          key={singleOpenDecision.decisionId}
          compact
          decision={singleOpenDecision}
          linkedTaskTitle={singleLinkedTask?.title}
          askerName={resolveMemberName(props.members, singleOpenDecision.askerMemberId, gt)}
          disabled={ledger.isReadOnly || ledger.mutating}
          disabledReason={inlineDisabledReason}
          onAnswer={handleInlineAnswer}
        />
      ) : null}
    </div>
  );
}
