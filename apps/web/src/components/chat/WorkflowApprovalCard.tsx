// 职责：等待审批的动态 workflow 运行卡：脚本名、来源路径、阶段清单、预算/规模徽章，以及 Once/Always/Deny。
// 边界：只读 dynamicWorkflow.get 与 approve/deny 命令；运行状态以线程投影为准，卡片只在其 awaiting 时挂载。
// 不变量：权限不足或无 runId 时不出操作按钮；Always 只在服务端说可记住时出现；阶段折叠保持原顺序。
import type { DynamicWorkflowApprovalPhase, EnvironmentId } from "@n9tools/contracts";
import { DynamicWorkflowRequestError } from "@n9tools/contracts";
import { formatTokens } from "@n9tools/shared/usageFormat";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { ShieldAlertIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import {
  approveDynamicWorkflow,
  denyDynamicWorkflow,
  dynamicWorkflowRunQueries,
} from "./dynamicWorkflowAtoms";
import {
  approvalPhaseCount,
  approvalScaleFacts,
  type ApprovalScaleFacts,
} from "./dynamicWorkflowUi.logic";
import { ImpactFrame } from "../ImpactFrame";

const isDynamicWorkflowRequestError = Schema.is(DynamicWorkflowRequestError);

function failureText(result: { readonly cause: Cause.Cause<unknown> }): string {
  const failure = Cause.squash(result.cause);
  return isDynamicWorkflowRequestError(failure) ? failure.message : String(failure);
}

export function WorkflowApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly canOperateWorkflow: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const detail = useEnvironmentQuery(
    dynamicWorkflowRunQueries({
      environmentId: props.environmentId,
      input: { runId: props.runId },
    }),
  );
  const canDecide =
    useAtomValue(approveDynamicWorkflow.permissionAtom(props.environmentId)) &&
    props.canOperateWorkflow;
  const approve = useAtomCommand(approveDynamicWorkflow, { reportFailure: false });
  const deny = useAtomCommand(denyDynamicWorkflow, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [decided, setDecided] = useState<"approved" | "denied" | null>(null);
  const [impact, setImpact] = useState(0);
  const [error, setError] = useState<string | null>(null);

  if (decided !== null) {
    return (
      <ComposerBanner.Root detached variant="success" width="fill">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <WorkflowIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="text-xs text-muted-foreground">
              {decided === "approved" ? (
                <T>Approved. The workflow is starting.</T>
              ) : (
                <T>Denied. The workflow will not run.</T>
              )}
            </span>
          </ComposerBanner.Content>
        </ComposerBanner.Row>
        <ImpactFrame nonce={impact} />
      </ComposerBanner.Root>
    );
  }

  const run = detail.data;
  if (run === null || run.run.status !== "awaiting_approval") {
    if (detail.error !== null) {
      return (
        <ComposerBanner.Root detached variant="error" width="fill">
          <ComposerBanner.Row>
            <ComposerBanner.Icon>
              <ShieldAlertIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="text-xs text-destructive">{detail.error}</span>
            </ComposerBanner.Content>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      );
    }
    return null;
  }
  const approval = run.run.approval;
  if (approval === undefined) return null;
  const scale = approvalScaleFacts(approval);
  const shownPhases = approvalPhaseCount(approval.phases.length, expanded);
  const hiddenPhases = approval.phases.length - shownPhases;
  const sourcePath = approval.sourcePath ?? null;

  const decide = async (choice: "once" | "always" | "deny") => {
    if (busy || !canDecide) return;
    setBusy(true);
    setError(null);
    const result =
      choice === "deny"
        ? await deny({ environmentId: props.environmentId, input: { runId: props.runId } })
        : await approve({
            environmentId: props.environmentId,
            input: { runId: props.runId, remember: choice === "always" },
          });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(failureText(result));
      return;
    }
    setImpact((nonce) => nonce + 1);
    setDecided(choice === "deny" ? "denied" : "approved");
  };

  return (
    <ComposerBanner.Root detached variant="warning" width="fill">
      <ComposerBanner.Row layout="approval">
        <ComposerBanner.Icon>
          <ShieldAlertIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span className="flex min-w-0 flex-col gap-1">
            <span className="truncate text-xs font-medium text-foreground">{approval.name}</span>
            <span className="text-2xs text-muted-foreground">{approval.description}</span>
            <span className="flex flex-wrap items-center gap-1">
              {sourcePath === null ? null : (
                <code className="max-w-full truncate rounded bg-muted/60 px-1 py-0.5 text-2xs text-muted-foreground">
                  {sourcePath}
                </code>
              )}
              <ScaleBadges scale={scale} />
            </span>
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="xs" disabled={busy || !canDecide} onClick={() => void decide("once")}>
            <T>Once</T>
          </Button>
          {approval.canRemember ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canDecide}
              onClick={() => void decide("always")}
            >
              <T>Always</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost-destructive"
            disabled={busy || !canDecide}
            onClick={() => void decide("deny")}
          >
            <T>Deny</T>
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      {approval.phases.length === 0 ? null : (
        <ComposerBanner.Children>
          <ol
            aria-label={gt`Workflow phases`}
            className="flex flex-col gap-0.5 ps-8 text-2xs text-muted-foreground sm:ps-7"
          >
            {approval.phases.slice(0, shownPhases).map((phase) => (
              <ApprovalPhaseRow key={phase.title} phase={phase} />
            ))}
          </ol>
          {hiddenPhases <= 0 ? null : (
            <Button
              size="xs"
              variant="ghost"
              className="ms-8 self-start sm:ms-7"
              aria-expanded={expanded}
              onClick={() => setExpanded((open) => !open)}
            >
              {expanded
                ? gt`Show fewer phases`
                : m(msg`Show ${{ count: hiddenPhases }} more phases`)}
            </Button>
          )}
        </ComposerBanner.Children>
      )}
      {error === null ? null : (
        <p role="alert" className="ps-8 text-2xs text-destructive sm:ps-7">
          {error}
        </p>
      )}
      <ImpactFrame nonce={impact} />
    </ComposerBanner.Root>
  );
}

function ApprovalPhaseRow(props: { readonly phase: DynamicWorkflowApprovalPhase }) {
  return (
    <li className="flex min-w-0 items-baseline gap-1">
      <span className="min-w-0 flex-1 truncate font-medium text-foreground/80">
        {props.phase.title}
      </span>
      {props.phase.detail === undefined ? null : (
        <span className="min-w-0 flex-2 truncate">{props.phase.detail}</span>
      )}
      {props.phase.model === undefined ? null : (
        <code className="shrink-0 text-muted-foreground/80">{props.phase.model}</code>
      )}
    </li>
  );
}

function ScaleBadges(props: { readonly scale: ApprovalScaleFacts }) {
  const m = useMessages();
  if (props.scale.budgetTokens === null && !props.scale.largeRun) return null;
  return (
    <>
      {props.scale.budgetTokens === null ? null : (
        <Badge variant="info" size="sm">
          {m(msg`Up to ${{ tokens: formatTokens(props.scale.budgetTokens) }} tokens`)}
        </Badge>
      )}
      {props.scale.largeRun ? (
        <Badge variant="warning" size="sm">
          <T>Large run</T>
        </Badge>
      ) : null}
    </>
  );
}
