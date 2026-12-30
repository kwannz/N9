// 职责：Needs-you 结构化决策卡：展示问题、关联任务、提问成员、可选项（高亮 recommendedIndex 推荐项）与自由文本答复，提交后推进任务并保留失败输入。
// 边界：纯受控展示与提交组件；不直接调用 WS RPC，写操作通过 onAnswer 回调委托给上层 Hook。
// 不变量：仅当 onAnswer 返回 ok===true 且仍对应当前 decisionId 时才清空草稿；异常或写锁忙碌均恢复 submitting 且保留输入；answered/canceled/expired 态只读；无持续重绘 CSS 动画。
import { NonNegativeInt, type RoomDecision, type RoomDecisionId } from "@n9tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CheckCircle2Icon, CheckIcon, HelpCircleIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import {
  buildDecisionOptionEntries,
  settleAsync,
  unexpectedRoomLedgerFailure,
  type RoomTaskLedgerFailure,
} from "./roomTaskLedger.logic";

export interface RoomDecisionAnswerPayload {
  readonly decisionId: RoomDecisionId;
  readonly selectedOptionIndex?: typeof NonNegativeInt.Type | null | undefined;
  readonly answerText?: string | null | undefined;
}

export interface RoomDecisionAnswerResult {
  readonly ok: boolean;
  readonly error: RoomTaskLedgerFailure | null;
}

interface DecisionDraftState {
  readonly decisionId: RoomDecisionId;
  readonly selectedOptionIndex: number | null;
  readonly answerText: string;
  readonly submitting: boolean;
  readonly error: RoomTaskLedgerFailure | null;
}

function emptyDraft(decisionId: RoomDecisionId): DecisionDraftState {
  return {
    decisionId,
    selectedOptionIndex: null,
    answerText: "",
    submitting: false,
    error: null,
  };
}

function closedStatusBadge(status: RoomDecision["status"]) {
  switch (status) {
    case "answered":
      return (
        <Badge variant="success" size="sm">
          <T>Answered</T>
        </Badge>
      );
    case "canceled":
      return (
        <Badge variant="secondary" size="sm">
          <T>Canceled</T>
        </Badge>
      );
    case "expired":
      return (
        <Badge variant="warning" size="sm">
          <T>Expired</T>
        </Badge>
      );
    case "open":
      return (
        <Badge variant="warning" size="sm">
          <T>Needs your decision</T>
        </Badge>
      );
  }
}

export function RoomDecisionCard(props: {
  readonly decision: RoomDecision;
  readonly linkedTaskTitle?: string | null | undefined;
  readonly askerName?: string | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly disabledReason?: string | null | undefined;
  readonly compact?: boolean | undefined;
  readonly onAnswer: (payload: RoomDecisionAnswerPayload) => Promise<RoomDecisionAnswerResult>;
}) {
  const gt = useGT();
  const { decision } = props;
  const [stored, setStored] = useState<DecisionDraftState>(() => emptyDraft(decision.decisionId));
  const draft =
    stored.decisionId === decision.decisionId ? stored : emptyDraft(decision.decisionId);
  const activeDecisionIdRef = useRef(decision.decisionId);
  const submitLockRef = useRef(false);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks current decisionId so late async submits from a replaced decision cannot clobber draft or submit lock
  useEffect(() => {
    activeDecisionIdRef.current = decision.decisionId;
    submitLockRef.current = false;
  }, [decision.decisionId]);

  const patchDraftForDecision = (
    targetDecisionId: RoomDecisionId,
    patch: Partial<Omit<DecisionDraftState, "decisionId">>,
  ) => {
    setStored((current) => {
      if (activeDecisionIdRef.current !== targetDecisionId) return current;
      const base = current.decisionId === targetDecisionId ? current : emptyDraft(targetDecisionId);
      return { ...base, ...patch };
    });
  };

  const isOpen = decision.status === "open";
  const controlsDisabled = props.disabled === true || draft.submitting;
  const trimmedText = draft.answerText.trim();
  const canSubmitCurrent =
    !controlsDisabled && (draft.selectedOptionIndex !== null || trimmedText.length > 0);
  const recommendedIndex =
    decision.recommendedIndex !== null &&
    Number.isInteger(decision.recommendedIndex) &&
    decision.recommendedIndex >= 0 &&
    decision.recommendedIndex < decision.options.length
      ? decision.recommendedIndex
      : null;
  const optionEntries = buildDecisionOptionEntries(decision.decisionId, decision.options);

  const submitAnswer = async (selectedIndex: number | null, text: string | null): Promise<void> => {
    if (!isOpen || props.disabled === true || submitLockRef.current) return;
    const normalizedText = text !== null && text.trim().length > 0 ? text.trim() : null;
    if (selectedIndex === null && normalizedText === null) return;

    const targetDecisionId = decision.decisionId;
    submitLockRef.current = true;
    patchDraftForDecision(targetDecisionId, { submitting: true, error: null });

    const settled = await settleAsync(() =>
      props.onAnswer({
        decisionId: targetDecisionId,
        ...(selectedIndex === null
          ? {}
          : { selectedOptionIndex: NonNegativeInt.make(selectedIndex) }),
        ...(normalizedText === null ? {} : { answerText: normalizedText }),
      }),
    );

    if (activeDecisionIdRef.current !== targetDecisionId) {
      return;
    }
    submitLockRef.current = false;

    if (!settled.ok) {
      patchDraftForDecision(targetDecisionId, {
        submitting: false,
        error: unexpectedRoomLedgerFailure(settled.error),
      });
      return;
    }

    if (!settled.value.ok) {
      patchDraftForDecision(targetDecisionId, {
        submitting: false,
        error: settled.value.error,
      });
      return;
    }

    patchDraftForDecision(targetDecisionId, {
      submitting: false,
      error: null,
      selectedOptionIndex: null,
      answerText: "",
    });
  };

  const resolvedOptionText =
    decision.selectedOptionIndex !== null &&
    Number.isInteger(decision.selectedOptionIndex) &&
    decision.selectedOptionIndex >= 0 &&
    decision.selectedOptionIndex < decision.options.length
      ? (decision.options[decision.selectedOptionIndex] ?? null)
      : null;
  const trimmedClosedAnswerText =
    decision.answerText !== null && decision.answerText.trim().length > 0
      ? decision.answerText
      : null;
  const hasClosedSummary =
    resolvedOptionText !== null || trimmedClosedAnswerText !== null || decision.answeredBy !== null;

  return (
    <article
      data-testid={`room-decision-card-${decision.decisionId}`}
      data-decision-status={decision.status}
      className={cn(
        "flex flex-col gap-2 rounded-lg border bg-card/70",
        isOpen ? "border-warning/40" : "border-border/60",
        props.compact ? "p-2.5" : "p-3",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {isOpen ? (
            <HelpCircleIcon className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
          ) : (
            <CheckCircle2Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          {closedStatusBadge(decision.status)}
          {props.askerName ? (
            <span className="truncate text-muted-foreground text-xs">
              <T>
                Asked by <Var>{props.askerName}</Var>
              </T>
            </span>
          ) : null}
        </div>
        {props.linkedTaskTitle ? (
          <span className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
            <T>
              Task: <Var>{props.linkedTaskTitle}</Var>
            </T>
          </span>
        ) : null}
      </div>

      <p className="whitespace-pre-wrap break-words font-medium text-foreground text-sm">
        {decision.question}
      </p>

      {isOpen ? (
        <>
          {optionEntries.length > 0 ? (
            <div role="group" aria-label={gt`Decision options`} className="flex flex-col gap-1.5">
              {optionEntries.map((entry) => {
                const isSelected = draft.selectedOptionIndex === entry.optionIndex;
                const isRecommended = recommendedIndex === entry.optionIndex;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    disabled={controlsDisabled}
                    aria-pressed={isSelected}
                    data-recommended={isRecommended ? "true" : undefined}
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
                      isSelected
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : isRecommended
                          ? "border-info/40 bg-info/5 text-foreground hover:bg-info/10"
                          : "border-border/70 bg-background text-foreground hover:bg-accent/50",
                    )}
                    onClick={() =>
                      patchDraftForDecision(decision.decisionId, {
                        selectedOptionIndex: isSelected ? null : entry.optionIndex,
                        error: null,
                      })
                    }
                  >
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                      {entry.option}
                    </span>
                    {isRecommended ? (
                      <Badge variant="info" size="sm">
                        <CheckIcon aria-hidden />
                        <T>Recommended</T>
                      </Badge>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Textarea
              size="sm"
              rows={props.compact ? 1 : 2}
              value={draft.answerText}
              disabled={controlsDisabled}
              aria-label={gt`Decision answer`}
              placeholder={
                optionEntries.length > 0
                  ? gt`Optional note or custom decision…`
                  : gt`Write your decision…`
              }
              onChange={(event) =>
                patchDraftForDecision(decision.decisionId, {
                  answerText: event.currentTarget.value,
                })
              }
            />
          </div>

          {props.disabledReason ? (
            <p className="text-muted-foreground text-xs">{props.disabledReason}</p>
          ) : null}

          {draft.error !== null ? (
            <div
              role="alert"
              className="flex flex-col gap-0.5 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-destructive text-xs"
            >
              <p className="font-medium">{draft.error.message}</p>
              {draft.error.howToFix ? <p className="opacity-90">{draft.error.howToFix}</p> : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {recommendedIndex !== null &&
            draft.selectedOptionIndex === null &&
            trimmedText.length === 0 ? (
              <Button
                size="compact"
                variant="outline"
                disabled={controlsDisabled}
                onClick={() => void submitAnswer(recommendedIndex, null)}
              >
                <T>Approve recommended</T>
              </Button>
            ) : null}
            <Button
              size="compact"
              disabled={!canSubmitCurrent}
              onClick={() => void submitAnswer(draft.selectedOptionIndex, draft.answerText)}
            >
              {draft.submitting ? <T>Submitting…</T> : <T>Submit decision</T>}
            </Button>
          </div>
        </>
      ) : hasClosedSummary ? (
        <div
          data-testid={`room-decision-summary-${decision.decisionId}`}
          className="flex flex-col gap-1 rounded-md bg-muted/50 px-2.5 py-2 text-xs"
        >
          {resolvedOptionText !== null ? (
            <p className="font-medium text-foreground">
              <T>
                Selected: <Var>{resolvedOptionText}</Var>
              </T>
            </p>
          ) : null}
          {trimmedClosedAnswerText !== null && trimmedClosedAnswerText !== resolvedOptionText ? (
            <p className="whitespace-pre-wrap break-words text-foreground">
              {trimmedClosedAnswerText}
            </p>
          ) : null}
          {decision.answeredBy !== null ? (
            <p className="text-muted-foreground">
              <T>
                Answered by <Var>{decision.answeredBy.name}</Var>
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
