// 职责：待审批工具请求卡片：展示请求详情、审批按钮，以及审批确认的命中反馈与防连击门控。
// 边界：只包装展示层的响应回调；真实审批 RPC 与响应状态由 TimelineRowCtx 上层持有。
// 不变量：同一次确认只播一次 ImpactFrame；同一决策、卡片槽位切换与紧接着出现的下一张卡片在冷却期内不提交。
import {
  canStopAskingInThread,
  showsFullAccessOverride,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@n9tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision, RuntimeRequestId } from "@n9tools/contracts";
import { createHitstopGate, type HitstopGate } from "@n9tools/client-runtime/ux/hitstopGate";
import { msg, T, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "lucide-react";
import {
  createContext,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useState,
  type ReactNode,
} from "react";
import { type PendingApproval } from "../../session-logic";
import { ImpactFrame } from "../ImpactFrame";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { TimelineRowCtx } from "./timelineRowContext";

const ApprovalHitstopContext = createContext<HitstopGate | null>(null);

/** Shares one collapse cooldown across the approval rows of a timeline. */
export function ApprovalHitstopProvider({ children }: { readonly children: ReactNode }) {
  const [gate] = useState(() => createHitstopGate());
  return <ApprovalHitstopContext value={gate}>{children}</ApprovalHitstopContext>;
}

const LONG_APPROVAL_LINES = 6;
const LONG_APPROVAL_CHARS = 600;

function isLongCommandApproval(approval: PendingApproval): boolean {
  if (approval.requestKind !== "command" || approval.pushHooks) return false;
  const detail = approval.detail ?? "";
  if (detail.length > LONG_APPROVAL_CHARS) return true;
  let lines = 1;
  for (let index = 0; index < detail.length; index += 1) {
    if (detail.charCodeAt(index) !== 10) continue;
    lines += 1;
    if (lines > LONG_APPROVAL_LINES) return true;
  }
  return false;
}

const APPROVAL_PRESENTATION = {
  command: {
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: msg("File change approval"), detailLabel: msg("File change") },
  "file-read": { label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: { label: msg("App permission approval"), detailLabel: msg("Permission request") },
  "mcp-elicitation": { label: msg("App access approval"), detailLabel: msg("App access request") },
} satisfies Record<PendingApproval["requestKind"], { label: string; detailLabel: string | Msg }>;

/** A pending approval as one card: what is asked, the request itself, then the answers. */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const {
    respondingRequestIds,
    canOperateThread,
    onRespondToApproval,
    stopAskingContext,
    onStopAskingInThread,
  } = use(TimelineRowCtx);
  const m = useMessages();
  const sharedHitstop = use(ApprovalHitstopContext);
  const [localSlotHitstop] = useState(() => createHitstopGate());
  const slotHitstop = sharedHitstop ?? localSlotHitstop;
  const [decisionHitstops] = useState(() => new Map<ProviderApprovalDecision, HitstopGate>());
  const [impact, setImpact] = useState(0);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const detailId = useId();
  const noteRowCollapsed = useEffectEvent(() => {
    if (respondingRequestIds.includes(approval.requestId)) {
      slotHitstop.noteSlotChange(performance.now());
    }
  });
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a row that shows up right after an answer must not take the rest of a double click
  useEffect(() => slotHitstop.noteSlotArrival(performance.now()), [slotHitstop]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a row that leaves while responding collapses the approval slot and guards the next row briefly
  useEffect(() => () => noteRowCollapsed(), []);
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  const collapsible = isLongCommandApproval(approval);
  // N9's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";
  const submit = async (decision: ProviderApprovalDecision, send: () => Promise<unknown>) => {
    const now = performance.now();
    if (slotHitstop.evaluate(now).code !== "allow") return;
    let actionHitstop = decisionHitstops.get(decision);
    if (actionHitstop === undefined) {
      actionHitstop = createHitstopGate();
      decisionHitstops.set(decision, actionHitstop);
    }
    if (actionHitstop.evaluate(now).code !== "allow") return;
    actionHitstop.noteSlotChange(now);
    setImpact((nonce) => nonce + 1);
    const result = await send();
    if (
      result !== null &&
      typeof result === "object" &&
      "_tag" in result &&
      result._tag === "Success"
    ) {
      slotHitstop.noteSlotChange(performance.now());
    }
    return result;
  };
  const respondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) =>
    onRespondToApproval
      ? submit(decision, () => onRespondToApproval(requestId, decision))
      : undefined;
  const offersStopAsking =
    canOperateThread &&
    onStopAskingInThread !== undefined &&
    stopAskingContext != null &&
    canStopAskingInThread({ ...stopAskingContext, approval });
  return (
    <div
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      className="relative my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs"
    >
      <ImpactFrame nonce={impact} />
      <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
              {m(label)}
            </span>
            {approval.appName ? (
              <span className="min-w-0 truncate text-muted-foreground">{approval.appName}</span>
            ) : null}
          </div>
        </div>
        {approval.fullAccessOverride && showsFullAccessOverride(stopAskingContext?.runtimeMode) ? (
          <span className="ms-auto">
            <Popover>
              <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                {m(FULL_ACCESS_OVERRIDE_QUESTION)}
              </PopoverTrigger>
              <PopoverPopup
                aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
                tooltipStyle
                side="top"
                className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
              >
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </PopoverPopup>
            </Popover>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
        {pushHooks ? (
          <>
            <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
              {m(PUSH_HOOKS_APPROVAL_QUESTION)}
            </span>
            <PushHooksApprovalDetails pushHooks={pushHooks} />
          </>
        ) : collapsible ? (
          <div className="flex min-w-0 flex-col gap-2" data-approval-collapsible="true">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">
                <T>Long command details are folded.</T>
              </span>
              <InlineButton
                aria-expanded={detailExpanded}
                aria-controls={detailId}
                onClick={() => setDetailExpanded((expanded) => !expanded)}
              >
                {detailExpanded ? <T>Hide command</T> : <T>Show full command</T>}
              </InlineButton>
            </div>
            <div id={detailId} hidden={!detailExpanded} className="min-w-0">
              {detailExpanded ? (
                <ApprovalText
                  text={approval.detail ?? m(presentation.label)}
                  label={m(presentation.detailLabel)}
                />
              ) : null}
            </div>
          </div>
        ) : (
          <ApprovalText
            text={approval.detail || m(presentation.label)}
            label={m(presentation.detailLabel)}
            {...(approval.requestKind === "command"
              ? {}
              : { className: "font-sans text-muted-foreground" })}
          />
        )}
      </div>
      {approval.reason ? (
        <p className="text-muted-foreground select-text wrap-anywhere">{approval.reason}</p>
      ) : null}
      {canRespond ? (
        onRespondToApproval ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 text-end">
            <ComposerPendingApprovalActions
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              onRespondToApproval={respondToApproval}
              onStopAsking={
                offersStopAsking
                  ? (requestId) => submit("accept", () => onStopAskingInThread(requestId))
                  : undefined
              }
            />
          </div>
        ) : null
      ) : (
        <p className="text-warning">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
    </div>
  );
});
