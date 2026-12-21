// 职责：在线程 composer 顶部问人面板中展示当前流程的待答问题并提交答案。
// 边界：只读 workflowsLive/workflowRunsAbout 与 answerWorkflowQuestion；不修改运行或设置。
// 核心不变量：一问必答、不提供跳过/关闭；requireReason 选项必须带非空理由才发送；
// 只读权限或提交中时禁用输入与按钮；无活跃问题时返回 null。

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@n9tools/contracts";
import {
  selectThreadWorkflowQuestions,
  workflowQuestionChoiceLabel,
  type ThreadWorkflowQuestionItem,
  type WorkflowQuestionChoice,
} from "@n9tools/client-runtime/workflows";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { WorkflowChoiceButtons } from "../workflows/WorkflowChoiceButtons";

export function ThreadWorkflowQuestionPanel({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string | null;
}) {
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const about = useEnvironmentQuery(
    threadId === null
      ? null
      : serverEnvironment.workflowRunsAbout({ environmentId, input: { subject: threadId } }),
  );
  const items = selectThreadWorkflowQuestions({
    liveSnapshot: live.data,
    aboutRuns: about.data?.runs,
    threadId,
  });
  const item = items[0];
  if (item === undefined) return null;
  return (
    <ThreadWorkflowQuestionCard
      key={`${item.runId}:${item.question.name}:${item.question.askedAt}`}
      environmentId={environmentId}
      item={item}
      total={items.length}
    />
  );
}

function ThreadWorkflowQuestionCard({
  environmentId,
  item,
  total,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: ThreadWorkflowQuestionItem;
  readonly total: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, question, runId } = item;
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
  });
  const [busy, setBusy] = useState(false);
  const [reasonChoice, setReasonChoice] = useState<WorkflowQuestionChoice | null>(null);
  const [reason, setReason] = useState("");
  const [reasonMissing, setReasonMissing] = useState(false);
  const trimmedReason = reason.trim();
  const reasonChoiceLabel =
    reasonChoice === null ? null : workflowQuestionChoiceLabel(view.choices, reasonChoice.value, m);
  const submit = async (choice: WorkflowQuestionChoice, givenReason: string) => {
    if (busy || !canAnswer) return;
    setBusy(true);
    const result = await answer({
      environmentId,
      input: {
        runId,
        name: question.name,
        choice: choice.value,
        ...(givenReason === "" ? {} : { reason: givenReason }),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setReasonChoice(null);
      setReason("");
      setReasonMissing(false);
    }
  };
  const choose = (choice: WorkflowQuestionChoice) => {
    if (busy || !canAnswer) return;
    if (!choice.requireReason) {
      void submit(choice, "");
      return;
    }
    if (trimmedReason === "") {
      setReasonChoice(choice);
      setReasonMissing(true);
      return;
    }
    void submit(choice, trimmedReason);
  };
  const submitReason = () => {
    if (reasonChoice === null) return;
    if (trimmedReason === "") {
      setReasonMissing(true);
      return;
    }
    void submit(reasonChoice, trimmedReason);
  };
  const cancelReason = () => {
    setReasonChoice(null);
    setReason("");
    setReasonMissing(false);
  };
  return (
    <div
      data-testid="workflow-question-panel"
      data-thread-workflow-question="true"
      className="flex flex-col gap-2 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">
            <T context="a workflow question waits for a person">Needs you</T>
            {total > 1 ? <span className="ms-2 tabular-nums">{`1 / ${total}`}</span> : null}
          </p>
          <h3 className="text-sm font-semibold break-words">{view.title}</h3>
        </div>
        {view.links.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-2">
            {view.links.map((link) => (
              <Button
                key={`${link.label}:${link.url}`}
                size="sm"
                variant="outline"
                render={<a href={link.url} target="_blank" rel="noreferrer" />}
              >
                {link.label}
                <ExternalLinkIcon aria-hidden />
              </Button>
            ))}
          </div>
        )}
      </div>
      {view.body === null ? null : (
        <div className="max-h-[min(--spacing(72),25dvh)] overflow-y-auto rounded-lg border border-border/60 bg-background/40 px-3 py-2">
          <ChatMarkdown text={view.body} cwd={undefined} className="text-sm" />
        </div>
      )}
      {/* Body and choices scroll apart, so long ones never push the reason or the composer away. */}
      <div className="max-h-[min(--spacing(72),25dvh)] overflow-y-auto overscroll-contain p-px">
        <WorkflowChoiceButtons
          choices={view.choices}
          disabled={busy || !canAnswer}
          onChoose={choose}
        />
      </div>
      {reasonChoice === null ? null : (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 p-2">
          <span className="max-h-12 overflow-y-auto text-xs font-medium wrap-anywhere">
            <T>
              Reason for <Var>{reasonChoiceLabel}</Var>
            </T>
          </span>
          <Textarea
            autoFocus
            size="sm"
            rows={3}
            value={reason}
            disabled={busy || !canAnswer}
            aria-label={gt`Reason for ${{ choice: reasonChoiceLabel ?? "" }}`}
            aria-invalid={reasonMissing && trimmedReason === "" ? true : undefined}
            placeholder={gt`Explain what should change, in a sentence.`}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setReason(value);
              if (value.trim() !== "") setReasonMissing(false);
            }}
          />
          {reasonMissing && trimmedReason === "" ? (
            <p role="alert" className="text-xs text-destructive">
              <T>Enter a reason before submitting.</T>
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={busy || !canAnswer} onClick={submitReason}>
              <T>Submit</T>
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={cancelReason}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
