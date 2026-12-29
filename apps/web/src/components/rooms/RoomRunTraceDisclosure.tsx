// 职责：已完成 Bot 气泡上方的单行折叠工作摘要条（已思考 Xs · 调用 N 个工具 · 修改 M 个文件），展开后按需订阅线程展示明细。
// 边界：折叠态零额外订阅；展开态复用 useEnvironmentThread，不引入轮询。
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  RoomTimelineRunSummary,
  ThreadId,
} from "@n9tools/contracts";
import * as Option from "effect/Option";
import { part, plural, T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronRightIcon,
  FileCode2Icon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentThread } from "../../state/threads";
import { formatCompactDuration } from "./roomBubble.logic";

const TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

function describeTurnItem(item: OrchestrationV2TurnItem, gt: ReturnType<typeof useGT>): string {
  if (item.title !== null && item.title.trim().length > 0) return item.title.trim();
  switch (item.type) {
    case "command_execution":
      return item.input.split("\n")[0]?.trim() || gt`Shell command`;
    case "file_change":
      return item.fileName;
    case "file_search":
      return item.pattern ? gt`Search ${{ pattern: item.pattern }}` : gt`File search`;
    case "web_search":
      return item.patterns?.[0] ? gt`Web search ${{ query: item.patterns[0] }}` : gt`Web search`;
    case "dynamic_tool":
      return item.toolName ?? gt`Tool call`;
    case "subagent":
      return item.prompt.slice(0, 80);
    default:
      return item.type;
  }
}

function ExpandedRunTraceDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runSummary: RoomTimelineRunSummary;
  readonly onOpenSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const threadState = useEnvironmentThread(props.environmentId, props.threadId);
  const projection = Option.getOrNull(threadState.data);
  const runItems = (projection?.turnItems ?? []).filter(
    (item) => item.runId === props.runSummary.runId,
  );
  const toolItems = runItems.filter((item) => TOOL_ITEM_TYPES.has(item.type));
  const reasoningItems = runItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }> =>
      item.type === "reasoning" && item.text.trim().length > 0,
  );
  const modifiedFiles = props.runSummary.modifiedFiles ?? [];

  return (
    <div className="mt-1.5 flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2 text-xs">
      {reasoningItems.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-muted-foreground">
            <T>Reasoning</T>
          </span>
          <p className="line-clamp-4 whitespace-pre-wrap break-words text-muted-foreground">
            {reasoningItems.map((item) => item.text.trim()).join("\n")}
          </p>
        </div>
      ) : null}
      {toolItems.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium text-muted-foreground">
            <T>Tool calls</T>
          </span>
          <ul className="flex flex-col gap-0.5">
            {toolItems.slice(0, 12).map((item) => (
              <li key={item.id} className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                {item.status === "completed" ? (
                  <CheckIcon className="size-3 shrink-0 text-success-foreground" aria-hidden />
                ) : (
                  <TerminalIcon className="size-3 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 truncate">{describeTurnItem(item, gt)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {modifiedFiles.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium text-muted-foreground">
            <T>Modified files</T>
          </span>
          <ul className="flex flex-wrap gap-1">
            {modifiedFiles.map((filePath) => (
              <li
                key={filePath}
                className="inline-flex max-w-full items-center gap-1 rounded bg-background/80 px-1.5 py-0.5 font-mono text-2xs text-foreground ring-1 ring-border/60"
              >
                <FileCode2Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{filePath}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {props.onOpenSession === undefined ? null : (
        <div className="flex justify-end">
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 font-medium text-primary hover:underline"
            onClick={props.onOpenSession}
          >
            <T>View full session</T>
            <ArrowUpRightIcon className="size-3" aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}

export function RoomRunTraceDisclosure(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runSummary: RoomTimelineRunSummary;
  readonly onOpenSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { runSummary } = props;

  const segments: string[] = [];
  if (runSummary.thinkingDurationMs !== undefined && runSummary.thinkingDurationMs > 0) {
    segments.push(
      gt`Thought for ${{ duration: formatCompactDuration(runSummary.thinkingDurationMs) }}`,
    );
  }
  if (runSummary.toolCallCount > 0) {
    segments.push(
      gt`${plural(
        { count: runSummary.toolCallCount },
        {
          one: part`${{ count: runSummary.toolCallCount }} tool call`,
          other: part`${{ count: runSummary.toolCallCount }} tool calls`,
        },
      )}`,
    );
  }
  const fileCount = runSummary.modifiedFiles?.length ?? 0;
  if (fileCount > 0) {
    segments.push(
      gt`${plural(
        { count: fileCount },
        {
          one: part`${{ count: fileCount }} file modified`,
          other: part`${{ count: fileCount }} files modified`,
        },
      )}`,
    );
  }
  if (segments.length === 0 && runSummary.durationMs !== undefined) {
    segments.push(gt`Took ${{ duration: formatCompactDuration(runSummary.durationMs) }}`);
  }
  if (segments.length === 0) return null;

  return (
    <div className="mb-1.5" data-testid="room-run-trace">
      <button
        type="button"
        aria-expanded={expanded}
        className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-muted-foreground text-xs transition-colors hover:bg-muted/60 hover:text-foreground"
        onClick={() => setExpanded((open) => !open)}
      >
        <ChevronRightIcon
          className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
          aria-hidden
        />
        <span className="truncate">{segments.join(" · ")}</span>
      </button>
      {expanded ? (
        <ExpandedRunTraceDetails
          environmentId={props.environmentId}
          threadId={props.threadId}
          runSummary={runSummary}
          onOpenSession={props.onOpenSession}
        />
      ) : null}
    </div>
  );
}
