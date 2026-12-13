/**
 * 职责：关系列表里的 workflow 行：阶段折叠、状态筛选、旁白、分段渲染、暂停/继续与规模提醒。
 * 边界：只接收已解析的 group 与控制回调；不发 RPC，也不缓存运行状态。
 * 不变量：每个阶段一次只渲染一页代理；筛选与分段都不改变 summary 里的总数。
 */
import {
  estimateWorkflowTokens,
  filterWorkflowGroup,
  summarizeWorkflowGroup,
  workflowGroupMembers,
  workflowLargeRunNotice,
  workflowMemberModelSelection,
  workflowMemberWindow,
  WORKFLOW_MEMBER_PAGE_SIZE,
  type SubagentWorkflowGroup,
  type RuntimeSubagent,
  type WorkflowAgentStatusFilter,
} from "@t4tools/client-runtime/state/subagentRuntime";
import type { SideThreadOpenIntent } from "@t4tools/client-runtime/side-thread";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import type { ProviderDriverKind, ProviderInstanceId, ServerProvider } from "@t4tools/contracts";
import { formatTokens } from "@t4tools/shared/usageFormat";
import { msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";
import { ChevronDownIcon, PauseIcon, PlayIcon, SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { AgentElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { cn } from "../../lib/utils";
import { textDirection } from "~/textDirection";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader, SectionHeaderStatus } from "../ui/collapsible-section-header";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

export function phaseElapsed(phase: SubagentWorkflowGroup["phases"][number]) {
  const instants = (key: "startedAt" | "completedAt") =>
    phase.members
      .map((member) => member[key])
      .filter((value) => value !== null)
      .sort();
  const running = phase.state === "running";
  const startedAt = instants("startedAt")[0] ?? null;
  const completedAt = running ? null : (instants("completedAt").at(-1) ?? null);
  return {
    status: running ? ("running" as const) : ("completed" as const),
    startedAt: running || completedAt !== null ? startedAt : null,
    completedAt,
  };
}

const PHASE_STATUS_LABEL = {
  running: msg({ context: "workflow phase status" })`running`,
  failed: msg({ context: "workflow phase status" })`failed`,
  stopped: msg({ context: "workflow phase status" })`stopped`,
  done: msg({ context: "workflow phase status" })`done`,
  "not started": msg({ context: "workflow phase status" })`not started`,
} satisfies Record<ReturnType<typeof phaseStatusLabel>, string | Msg>;

function phaseStatusLabel(phase: SubagentWorkflowGroup["phases"][number]) {
  if (phase.state === "running") return "running";
  if (phase.members.some((member) => member.status === "failed")) return "failed";
  if (
    phase.members.some((member) => member.status === "cancelled" || member.status === "interrupted")
  ) {
    return "stopped";
  }
  return phase.state === "done" ? "done" : "not started";
}

const WORKFLOW_AGENT_FILTERS: ReadonlyArray<{
  readonly filter: WorkflowAgentStatusFilter;
  readonly status: string | null;
}> = [
  { filter: "all", status: null },
  { filter: "running", status: "running" },
  { filter: "queued", status: "queued" },
  { filter: "failed", status: "failed" },
  { filter: "completed", status: "completed" },
  { filter: "stopped", status: "cancelled" },
];

export function WorkflowAgentFilterBar(props: {
  readonly filter: WorkflowAgentStatusFilter;
  readonly onChange: (filter: WorkflowAgentStatusFilter) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      role="group"
      aria-label={gt`Filter workflow agents`}
      className="flex flex-wrap items-center gap-1 py-1 pl-2"
    >
      {WORKFLOW_AGENT_FILTERS.map((entry) => (
        <Button
          key={entry.filter}
          size="micro"
          variant={props.filter === entry.filter ? "secondary" : "ghost-muted"}
          aria-pressed={props.filter === entry.filter}
          onClick={() => props.onChange(entry.filter)}
        >
          {entry.status === null ? gt`All` : threadRelationshipStatusLabel(entry.status, m)}
        </Button>
      ))}
    </div>
  );
}

function WorkflowMemberRow({
  member,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  driver,
  onOpen,
}: {
  member: RuntimeSubagent;
  providerInstanceId: ProviderInstanceId;
  provider: ServerProvider | undefined;
  providers: ReadonlyArray<ServerProvider> | undefined;
  providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  driver: ProviderDriverKind | undefined;
  onOpen: (threadId: string, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const threadId = member.childThreadId;
  const canOpen = threadId !== null;
  return (
    <li>
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              part="row"
              aria-label={gt`Open ${{ title: member.title }} chat`}
              disabled={!canOpen}
              {...(canOpen ? trigger((intent) => onOpen(threadId, intent)) : {})}
            />
          }
        >
          <ThreadRelationshipIcon
            driver={driver}
            provider={provider}
            providerEntries={providerEntries}
            status={member.status}
          />
          <span className="min-w-0 flex-1 truncate text-left" dir={textDirection(member.title)}>
            {member.title}
          </span>
          <span className="sr-only">{member.status}</span>
          {member.usage?.totalTokens !== undefined ? (
            <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
              {formatTokens(member.usage.totalTokens)}
            </span>
          ) : null}
          {member.usage?.totalTokens !== undefined && member.startedAt ? (
            <span aria-hidden className="shrink-0 text-2xs text-muted-foreground/60">
              ·
            </span>
          ) : null}
          {member.startedAt ? (
            <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
              <AgentElapsed agent={member} />
            </span>
          ) : null}
        </TooltipTrigger>
        <ThreadHoverCardPopup side="left">
          <SubagentTooltipContent
            title={member.title}
            model={member.model}
            providerInstanceId={providerInstanceId}
            origin="provider_native"
            modelSelection={workflowMemberModelSelection(member, providerInstanceId)}
            provider={provider}
            providers={providers}
            driver={driver}
            elapsed={<AgentElapsed agent={member} />}
            status={member.status}
            result={member.result ?? member.error}
            progress={member.progress}
          />
        </ThreadHoverCardPopup>
      </Tooltip>
    </li>
  );
}

export function ThreadLineageWorkflowRow({
  group,
  header,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  driver,
  onOpenThread,
  onStop,
  onContinue,
  onPause,
  onResumePaused,
  stopping,
  continuing,
  pausing = false,
  stopDisabled,
  ultracodeEnabled = false,
}: {
  readonly group: SubagentWorkflowGroup;
  readonly header: ReactNode;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly driver: ProviderDriverKind | undefined;
  readonly onOpenThread: (threadId: string, intent: SideThreadOpenIntent) => void;
  readonly onStop?: (() => void) | undefined;
  readonly onContinue?: (() => void) | undefined;
  /** 原位暂停；与停止整个运行不同，运行与子线程都保留。 */
  readonly onPause?: (() => void) | undefined;
  readonly onResumePaused?: (() => void) | undefined;
  readonly stopping: boolean;
  readonly continuing?: boolean | undefined;
  readonly pausing?: boolean | undefined;
  readonly stopDisabled: boolean;
  readonly ultracodeEnabled?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [phaseOpen, setPhaseOpen] = useState<ReadonlyMap<number, boolean>>(() => new Map());
  const [agentFilter, setAgentFilter] = useState<WorkflowAgentStatusFilter>("all");
  const [memberPages, setMemberPages] = useState<ReadonlyMap<number, number>>(() => new Map());
  const label = group.workflow.workflowName ?? group.workflow.title;
  const paused = group.workflow.paused === true;
  const summary = summarizeWorkflowGroup(group);
  const filtered = filterWorkflowGroup(group, agentFilter);
  const phases = filtered.phases.filter((phase) => phase.members.length > 0);
  const showLargeRunNotice = workflowLargeRunNotice({
    agentCount: summary.counts.total,
    estimatedTokens: estimateWorkflowTokens({
      agents: workflowGroupMembers(group),
      totalTokens: group.workflow.usage?.totalTokens,
    }),
    ultracodeEnabled,
  });
  const unphasedWindow = workflowMemberWindow(
    filtered.unphasedMembers,
    memberPages.get(-1) ?? WORKFLOW_MEMBER_PAGE_SIZE,
  );
  return (
    <li className="group" data-workflow-expanded={expanded ? "" : undefined}>
      <div className={cn("relative", THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS)}>
        {header}
        {onStop || onContinue || onPause || onResumePaused ? (
          <div className="pointer-events-none absolute right-9 top-1/2 flex -translate-y-1/2 items-center gap-1 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            {onPause || onResumePaused ? (
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={
                      paused ? gt`Resume workflow ${{ label }}` : gt`Pause workflow ${{ label }}`
                    }
                    disabled={pausing}
                    onClick={paused ? onResumePaused : onPause}
                  />
                }
                label={paused ? <T>Resume workflow</T> : <T>Pause workflow</T>}
                side="left"
              >
                {pausing ? (
                  <Spinner aria-hidden size="xs" />
                ) : paused ? (
                  <PlayIcon aria-hidden className="size-3 fill-current" />
                ) : (
                  <PauseIcon aria-hidden className="size-3 fill-current" />
                )}
              </SharedTooltipTrigger>
            ) : null}
            {onContinue ? (
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt`Continue workflow ${{ label }}`}
                    disabled={continuing}
                    onClick={onContinue}
                  />
                }
                label={
                  <>
                    <T>Continue workflow</T>
                  </>
                }
                side="left"
              >
                {continuing ? (
                  <Spinner aria-hidden size="xs" />
                ) : (
                  <PlayIcon aria-hidden className="size-3 fill-current" />
                )}
              </SharedTooltipTrigger>
            ) : null}
            {onStop ? (
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    tone="destructive"
                    aria-label={gt`Stop workflow ${{ label }}`}
                    disabled={stopDisabled}
                    onClick={onStop}
                  />
                }
                label={
                  <>
                    <T>Stop entire workflow</T>
                  </>
                }
                side="left"
              >
                {stopping ? (
                  <Spinner aria-hidden size="xs" />
                ) : (
                  <SquareIcon aria-hidden className="size-3 fill-current" />
                )}
              </SharedTooltipTrigger>
            ) : null}
          </div>
        ) : null}
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part="secondary"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse ${{ label }}` : gt`Expand ${{ label }}`}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </ThreadDetailsControl>
      </div>
      {expanded ? (
        <ul className="m-0 list-none p-0 ps-4">
          {showLargeRunNotice ? (
            <li
              role="note"
              className="mx-1 my-1 rounded-md border border-warning/32 bg-warning-surface px-2 py-1 text-2xs text-warning-foreground"
            >
              <T>
                This workflow is large. Its agents may use a lot of tokens; it keeps running until
                you stop it.
              </T>
            </li>
          ) : null}
          <li className="flex min-w-0 flex-col gap-0.5 px-2 py-1 text-2xs text-muted-foreground">
            <span className="flex flex-wrap items-center gap-x-1.5 tabular-nums">
              <span>
                {summary.counts.settled}/{summary.counts.total} {gt`agents`}
              </span>
              {summary.phaseCount === 0 ? null : (
                <>
                  <span aria-hidden>·</span>
                  <span>
                    {summary.phasesDone}/{summary.phaseCount} {gt`phases`}
                  </span>
                </>
              )}
              {summary.totalTokens === null ? null : (
                <>
                  <span aria-hidden>·</span>
                  <span>{gt`${{ tokens: formatTokens(summary.totalTokens) }} tokens`}</span>
                </>
              )}
            </span>
            {group.workflow.progress === null ? null : (
              <span className="truncate">{group.workflow.progress}</span>
            )}
          </li>
          {group.workflow.recentActivity.length === 0 ? null : (
            <li className="min-w-0 whitespace-pre-line px-2 text-2xs text-muted-foreground/80">
              {group.workflow.recentActivity.map((line) => line.summary).join("\n")}
            </li>
          )}
          <li>
            <WorkflowAgentFilterBar
              filter={agentFilter}
              onChange={(next) => {
                setAgentFilter(next);
                setMemberPages(new Map());
              }}
            />
          </li>
          {phases.map((phase) => {
            const open = phaseOpen.get(phase.index) ?? phase.state === "running";
            const status = phaseStatusLabel(phase);
            const window = workflowMemberWindow(
              phase.members,
              memberPages.get(phase.index) ?? WORKFLOW_MEMBER_PAGE_SIZE,
            );
            return (
              <li key={phase.index}>
                <CollapsibleSectionHeader
                  variant="panel"
                  tone={phase.state === "running" ? "emphasized" : "muted"}
                  expanded={open}
                  aria-label={
                    open
                      ? gt`Collapse ${{ title: phase.title }} phase, ${{ status: m(PHASE_STATUS_LABEL[status]) }}`
                      : gt`Expand ${{ title: phase.title }} phase, ${{ status: m(PHASE_STATUS_LABEL[status]) }}`
                  }
                  onClick={() => setPhaseOpen((phases) => new Map(phases).set(phase.index, !open))}
                  accessory={
                    <>
                      {status === "failed" ? (
                        <SectionHeaderStatus>
                          <T context="workflow phase status">Failed</T>
                        </SectionHeaderStatus>
                      ) : null}
                      <span className="shrink-0 text-2xs font-normal tabular-nums">
                        {gt`${plural(
                          { count: phase.members.length },
                          {
                            one: part`${{ settled: phase.settledCount }}/${{ count: phase.members.length }} agent`,
                            other: part`${{ settled: phase.settledCount }}/${{ count: phase.members.length }} agents`,
                          },
                        )}`}
                      </span>
                      <span className="shrink-0 text-2xs font-normal tabular-nums empty:hidden">
                        <AgentElapsed agent={phaseElapsed(phase)} />
                      </span>
                    </>
                  }
                >
                  {phase.title}
                </CollapsibleSectionHeader>
                {open ? (
                  <>
                    <ul className="m-0 list-none p-0">
                      {window.visible.map((member) => (
                        <WorkflowMemberRow
                          key={member.id}
                          member={member}
                          providerInstanceId={providerInstanceId}
                          provider={provider}
                          providers={providers}
                          providerEntries={providerEntries}
                          driver={driver}
                          onOpen={onOpenThread}
                        />
                      ))}
                    </ul>
                    {window.hiddenCount > 0 ? (
                      <div className="ps-2">
                        <Button
                          size="micro"
                          variant="ghost-muted"
                          onClick={() =>
                            setMemberPages((current) =>
                              new Map(current).set(
                                phase.index,
                                (current.get(phase.index) ?? WORKFLOW_MEMBER_PAGE_SIZE) +
                                  WORKFLOW_MEMBER_PAGE_SIZE,
                              ),
                            )
                          }
                        >
                          {gt`${plural(
                            { count: window.hiddenCount },
                            {
                              one: part`Show ${{ count: window.hiddenCount }} more agent`,
                              other: part`Show ${{ count: window.hiddenCount }} more agents`,
                            },
                          )}`}
                        </Button>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </li>
            );
          })}
          {unphasedWindow.visible.map((member) => (
            <WorkflowMemberRow
              key={member.id}
              member={member}
              providerInstanceId={providerInstanceId}
              provider={provider}
              providers={providers}
              providerEntries={providerEntries}
              driver={driver}
              onOpen={onOpenThread}
            />
          ))}
          {unphasedWindow.hiddenCount > 0 ? (
            <li className="ps-2">
              <Button
                size="micro"
                variant="ghost-muted"
                onClick={() =>
                  setMemberPages((current) =>
                    new Map(current).set(
                      -1,
                      (current.get(-1) ?? WORKFLOW_MEMBER_PAGE_SIZE) + WORKFLOW_MEMBER_PAGE_SIZE,
                    ),
                  )
                }
              >
                {gt`${plural(
                  { count: unphasedWindow.hiddenCount },
                  {
                    one: part`Show ${{ count: unphasedWindow.hiddenCount }} more agent`,
                    other: part`Show ${{ count: unphasedWindow.hiddenCount }} more agents`,
                  },
                )}`}
              </Button>
            </li>
          ) : null}
          {phases.length === 0 && filtered.unphasedMembers.length === 0 ? (
            <li className="px-2.5 py-1.5 text-2xs text-muted-foreground/70">
              {agentFilter === "all" ? <T>No agents yet</T> : <T>No agents match this filter</T>}
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}
