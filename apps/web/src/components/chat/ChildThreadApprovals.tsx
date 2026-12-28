// 职责：子线程待审批列表：逐张展示审批卡并把确认动作送入线程命令。
// 边界：只消费 childThreadApprovalsAtom 与 respondToApproval 命令；不回写父线程状态。
// 不变量：成功提交后与下一张卡片紧接着出现时，共享冷却拦截误点；失败重置本地门控以允许立即重试。
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { createHitstopGate, type HitstopGate } from "@n9tools/client-runtime/ux/hitstopGate";
import type { ChildThreadApproval } from "@n9tools/client-runtime/state/thread-requests";
import {
  canStopAskingInThread,
  showsFullAccessOverride,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@n9tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";
import { ImpactFrame } from "../ImpactFrame";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { stopAskingInThread, useStopAskingContext } from "./stopAskingInThread";

function ChildApproval({
  entry,
  slotHitstop,
}: {
  entry: ChildThreadApproval;
  slotHitstop: HitstopGate;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hitstop] = useState(() => createHitstopGate());
  const [impact, setImpact] = useState(0);
  const noteRowCollapsed = useEffectEvent(() => {
    if (responding) slotHitstop.noteSlotChange(performance.now());
  });
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a row that shows up right after an answer must not take the rest of a double click
  useEffect(() => slotHitstop.noteSlotArrival(performance.now()), [slotHitstop]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a row that leaves while responding collapses the approval list and guards the next row briefly
  useEffect(() => () => noteRowCollapsed(), []);
  const { approval } = entry;
  const stopAskingContext = useStopAskingContext(entry.thread);
  const respondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    stopAsking?: true,
  ) => {
    if (!canRespond || responding) return;
    const now = performance.now();
    if (slotHitstop.evaluate(now).code !== "allow") return;
    if (hitstop.evaluate(now).code !== "allow") return;
    hitstop.noteSlotChange(now);
    setResponding(true);
    setError(null);
    setImpact((nonce) => nonce + 1);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        requestId,
        decision,
        ...(stopAsking && { stopAsking }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      hitstop.reset();
      const failure = squashAtomCommandFailure(result);
      setError(thrownErrorMessage(failure, messages) ?? gt`Failed to submit approval decision.`);
    } else if (result._tag === "Success") {
      slotHitstop.noteSlotChange(performance.now());
    }
    setResponding(false);
    return result;
  };
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className="relative rounded-lg border border-border bg-background p-3 text-xs"
    >
      <ImpactFrame nonce={impact} />
      <p className="mb-2 font-medium">
        <T>
          Approval needed from <Var>{entry.title}</Var>
        </T>
      </p>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride && showsFullAccessOverride(stopAskingContext?.runtimeMode) ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={respondToApproval}
          stopAskingThreadTitle={entry.title}
          onStopAsking={
            canRespond &&
            stopAskingContext !== null &&
            canStopAskingInThread({ ...stopAskingContext, approval })
              ? (requestId) =>
                  stopAskingInThread(entry.thread, () =>
                    respondToApproval(requestId, "accept", true),
                  )
              : undefined
          }
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const [slotHitstop] = useState(() => createHitstopGate());
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          slotHitstop={slotHitstop}
        />
      ))}
    </div>
  );
}
