// 职责：线程上下文窗口行与按需详情面板：展示上下文拆解、缓存命中与过期倒计时、最新压缩/交接摘要及省略指针，并提供 /compact 与 /clear 控制。
// 边界：只通过 client-runtime 的 thread-context RPC 与既有线程投影派生数据；不读取热 shell 快照，不复制服务端逻辑。
// 不变量：详情只在用户展开后请求；写控制经 permissionAtom 门控且按环境/线程串行；折叠时不为面板订阅投影或时钟。
import { useAtomValue } from "@effect/atom-react";
import {
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t4tools/client-runtime/state/context-window";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t4tools/client-runtime/state/runtime";
import {
  createThreadContextEnvironmentCommands,
  requestThreadContext,
} from "@t4tools/client-runtime/rpc/thread-context";
import { thrownErrorMessage } from "@t4tools/client-runtime/errors";
import { providerClients } from "@t4tools/client-runtime/provider-clients";
import {
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ThreadContext,
  type ScopedThreadRef,
  type ThreadId,
} from "@t4tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useComposerDraftStore } from "../../composerDraftStore";
import { scopeThreadRef } from "@t4tools/client-runtime/environment";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { formatBytes } from "../../lib/formatBytes";
import { randomUUID } from "../../lib/utils";
import { useQuietThreadProjection } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatExpiresInLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RelativeTime } from "../RelativeTime";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  contextBreakdownRows,
  controlThreadContextInput,
  omittedPointerKey,
  resolveContextCacheUsage,
  type ContextBreakdownKey,
} from "./ThreadDetailsContext.logic";
import { UsageRow } from "./ThreadDetailsUsageRow";

const threadContextRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:thread-context:read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadContext,
  execute: (input) => requestThreadContext(input),
});

const threadContextControl = createThreadContextEnvironmentCommands(connectionAtomRuntime).control;

interface LoadedThreadContext {
  readonly key: string;
  readonly context: OrchestrationV2ThreadContext | null;
  readonly loading: boolean;
  readonly error: string | null;
}

const EMPTY_LOADED: LoadedThreadContext = {
  key: "",
  context: null,
  loading: false,
  error: null,
};

function breakdownLabel(key: ContextBreakdownKey) {
  switch (key) {
    case "messages":
      return <T>Conversation messages</T>;
    case "turnItems":
      return <T>Turn items (tools & steps)</T>;
    case "handoffs":
      return <T>Context handoffs</T>;
    case "compactions":
      return <T>Compactions</T>;
    case "runs":
      return <T>Runs</T>;
  }
}

/** The thread's context window row; opening it fetches and shows the full context details on demand. */
export function ThreadDetailsContext({
  usage,
  environmentId: explicitEnvironmentId,
  threadId: explicitThreadId,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  const routeTarget = useThreadRouteTarget();
  const draftSession = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const threadRef: ScopedThreadRef | null =
    explicitEnvironmentId !== undefined && explicitThreadId !== undefined
      ? scopeThreadRef(explicitEnvironmentId, explicitThreadId)
      : routeTarget?.kind === "server"
        ? routeTarget.threadRef
        : draftSession !== null
          ? scopeThreadRef(draftSession.environmentId, draftSession.threadId)
          : null;
  const readContext = useAtomCommand(threadContextRead, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<LoadedThreadContext>(EMPTY_LOADED);
  const key = threadRef === null ? "" : `${threadRef.environmentId}:${threadRef.threadId}`;
  const current = loaded.key === key ? loaded : EMPTY_LOADED;

  const loadContext = () => {
    if (threadRef === null) return;
    const targetKey = `${threadRef.environmentId}:${threadRef.threadId}`;
    setLoaded({ key: targetKey, context: null, loading: true, error: null });
    void readContext({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).then((result) => {
      if (result._tag === "Success") {
        setLoaded({ key: targetKey, context: result.value, loading: false, error: null });
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      setLoaded({
        key: targetKey,
        context: null,
        loading: false,
        error:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("The thread context could not be loaded.")),
      });
    });
  };

  const toggleDetails = () => {
    if (open) {
      setOpen(false);
      return;
    }
    if (threadRef === null) return;
    setOpen(true);
    if (current.context === null && !current.loading) loadContext();
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
              : usedTokens
          }
          ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
          onActivate={threadRef !== null ? toggleDetails : undefined}
          expanded={open}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null
                  ? gt`Context: ${{ used }}% used`
                  : gt`Context: ${{ usedTokens }} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              {inputTokens !== null ? (
                <span className="text-muted-foreground">
                  {cachedInputTokens !== null && cachedInputTokens > 0
                    ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                    : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {outputTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold, m, locale)}
                </span>
              ) : null}
            </>
          }
        />
      </div>
      {open && threadRef !== null ? (
        <ThreadContextDetailsPanel
          usage={usage}
          threadRef={threadRef}
          context={current.context}
          loading={current.loading}
          error={current.error}
          onRetry={loadContext}
        />
      ) : null}
    </ThreadDetailsSection>
  );
}

function ThreadContextDetailsPanel(props: {
  readonly usage: ContextWindowSnapshot;
  readonly threadRef: ScopedThreadRef;
  readonly context: OrchestrationV2ThreadContext | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const instructionId = useId();
  const projection = useQuietThreadProjection(props.threadRef)?.projection ?? null;
  const activeProviderThread =
    projection?.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    ) ?? null;
  const liveUsage = latestProviderTurnTokenUsage(
    projection === null ? [] : keptProviderTurns(projection),
    projection ?? undefined,
    activeProviderThread,
  );
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const cache = resolveContextCacheUsage({
    usage: props.usage,
    liveUsage,
    nowMs,
  });
  const canControl = useAtomValue(
    threadContextControl.permissionAtom(props.threadRef.environmentId),
  );
  const controlContext = useAtomCommand(threadContextControl, { reportFailure: false });
  const [instruction, setInstruction] = useState("");
  const [busyAction, setBusyAction] = useState<"compact" | "clear" | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [controlStatus, setControlStatus] = useState<string | null>(null);

  const runControl = async (action: "compact" | "clear") => {
    if (!canControl || busyAction !== null) return;
    setBusyAction(action);
    setControlError(null);
    setControlStatus(null);
    const result = await controlContext({
      environmentId: props.threadRef.environmentId,
      input: controlThreadContextInput({
        threadId: props.threadRef.threadId,
        commandId: CommandId.make(randomUUID()),
        action,
        instruction,
      }),
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setControlError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("The thread context command failed.")),
      );
      return;
    }
    setInstruction("");
    setControlStatus(m(msg`Sent ${{ command: result.value.commandText }}`));
    props.onRetry();
  };

  return (
    <div
      className="mt-2 flex flex-col gap-2.5 rounded-lg border border-border/60 bg-muted/20 p-2.5 text-xs"
      data-thread-context-details
    >
      {props.loading ? (
        <p className="text-muted-foreground" role="status">
          <T>Loading thread context…</T>
        </p>
      ) : props.error !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-destructive" role="alert">
            {props.error}
          </p>
          <Button size="compact" variant="outline" onClick={props.onRetry}>
            {gt`Retry`}
          </Button>
        </div>
      ) : props.context === null ? (
        <p className="text-muted-foreground">
          <T>No context details loaded yet.</T>
        </p>
      ) : (
        <>
          <section className="flex flex-col gap-1" data-thread-context-breakdown>
            <h4 className="font-medium text-muted-foreground text-2xs uppercase tracking-wide">
              <T>Context breakdown</T>
            </h4>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-2 gap-y-0.5">
              {contextBreakdownRows(props.context.breakdown).map((row) => (
                <div key={row.key} className="col-span-3 grid grid-cols-subgrid items-baseline">
                  <span className="truncate text-foreground/80">{breakdownLabel(row.key)}</span>
                  <span className="text-end tabular-nums">{row.count}</span>
                  <span className="w-12 text-end text-muted-foreground tabular-nums">
                    {row.bytes === null ? "" : formatBytes(row.bytes)}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-muted-foreground">
              <T>System &amp; instructions</T>:{" "}
              {props.context.boundary.reason === "fresh_context" ? (
                <T>Fresh context</T>
              ) : (
                <T>Thread start</T>
              )}
              {props.context.boundary.runOrdinal > 0
                ? ` · ${m(msg`run ${{ ordinal: props.context.boundary.runOrdinal }}`)}`
                : null}
              {props.context.boundary.providerThreadId === null
                ? null
                : ` · ${props.context.boundary.providerThreadId}`}
            </p>
            <p className="text-muted-foreground">
              {m(
                msg`${{ active: props.context.breakdown.activeRuns }} active runs · ${{ pending: props.context.breakdown.pendingHandoffs }} pending handoffs`,
              )}
            </p>
          </section>

          <section className="flex flex-col gap-1" data-thread-context-cache>
            <h4 className="font-medium text-muted-foreground text-2xs uppercase tracking-wide">
              <T>Prompt cache</T>
            </h4>
            <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
              <span className="text-muted-foreground">
                <T>Cache read</T>
              </span>
              <span className="text-end tabular-nums">
                {cache.cacheReadTokens === null
                  ? "-"
                  : cache.cacheReadTokens.toLocaleString(locale)}
              </span>
              <span className="text-muted-foreground">
                <T>Cache write</T>
              </span>
              <span className="text-end tabular-nums">
                {cache.cacheWriteTokens === null
                  ? "-"
                  : cache.cacheWriteTokens.toLocaleString(locale)}
              </span>
              <span className="text-muted-foreground">
                <T>Cache expiry</T>
              </span>
              <span className="text-end">
                {cache.expiresAt === null
                  ? m(msg("Not reported"))
                  : formatExpiresInLabel(cache.expiresAt, nowMs, m)}
              </span>
            </div>
          </section>

          <section className="flex flex-col gap-1" data-thread-context-latest>
            <h4 className="font-medium text-muted-foreground text-2xs uppercase tracking-wide">
              <T>Latest compaction</T>
            </h4>
            {props.context.latestCompaction === null ? (
              <p className="text-muted-foreground">
                <T>No compaction recorded.</T>
              </p>
            ) : (
              <>
                <p className="text-muted-foreground">
                  {props.context.latestCompaction.driver === null
                    ? m(msg("Unknown source"))
                    : (providerClients.get(props.context.latestCompaction.driver)?.label ??
                      props.context.latestCompaction.driver)}{" "}
                  · {props.context.latestCompaction.status}
                  {props.context.latestCompaction.beforeTokenCount === null ||
                  props.context.latestCompaction.afterTokenCount === null
                    ? null
                    : ` · ${formatContextWindowTokens(props.context.latestCompaction.beforeTokenCount, locale)} → ${formatContextWindowTokens(props.context.latestCompaction.afterTokenCount, locale)}`}
                </p>
                <p className="text-muted-foreground">
                  <RelativeTime
                    timestamp={formatContextTimestamp(props.context.latestCompaction.updatedAt)}
                  />
                </p>
                {props.context.latestCompaction.summary === null ? (
                  <p className="text-muted-foreground">
                    <T>No summary text.</T>
                  </p>
                ) : (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-sans text-muted-foreground">
                    {props.context.latestCompaction.summary}
                  </pre>
                )}
              </>
            )}
          </section>

          <section className="flex flex-col gap-1" data-thread-context-handoff>
            <h4 className="font-medium text-muted-foreground text-2xs uppercase tracking-wide">
              <T>Latest handoff</T>
            </h4>
            {props.context.latestHandoff === null ? (
              <p className="text-muted-foreground">
                <T>No context handoff recorded.</T>
              </p>
            ) : (
              <>
                <p className="text-muted-foreground">
                  {props.context.latestHandoff.strategy} · {props.context.latestHandoff.status}
                  {props.context.latestHandoff.deliveryStatus === null
                    ? null
                    : ` · ${props.context.latestHandoff.deliveryStatus}`}
                  {" · "}
                  {m(msg`${{ count: props.context.latestHandoff.omittedItems }} omitted items`)}
                </p>
                <p className="text-muted-foreground">
                  <RelativeTime
                    timestamp={formatContextTimestamp(props.context.latestHandoff.updatedAt)}
                  />
                </p>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-sans text-muted-foreground">
                  {props.context.latestHandoff.summaryText}
                </pre>
              </>
            )}
          </section>

          <section className="flex flex-col gap-1" data-thread-context-omitted>
            <h4 className="font-medium text-muted-foreground text-2xs uppercase tracking-wide">
              <T>Omitted pointers</T>
            </h4>
            {props.context.omittedPointers.length === 0 ? (
              <p className="text-muted-foreground">
                <T>No omitted pointers.</T>
              </p>
            ) : (
              <ul className="flex max-h-32 flex-col gap-0.5 overflow-auto font-mono text-2xs text-muted-foreground">
                {props.context.omittedPointers.map((pointer) => (
                  <li key={omittedPointerKey(pointer)} className="break-all">
                    {pointer.kind} · {pointer.source} · {pointer.id}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <section className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
        <label
          htmlFor={instructionId}
          className="font-medium text-muted-foreground text-2xs uppercase tracking-wide"
        >
          <T>Context controls</T>
        </label>
        <Input
          id={instructionId}
          size="compact"
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          placeholder={m(msg("Optional focus for /compact, or first prompt after /clear"))}
          disabled={!canControl || busyAction !== null}
        />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="compact"
            disabled={!canControl || busyAction !== null}
            onClick={() => void runControl("compact")}
          >
            {busyAction === "compact" ? gt`Compacting…` : gt`Run /compact`}
          </Button>
          <Button
            size="compact"
            variant="outline"
            disabled={!canControl || busyAction !== null}
            onClick={() => void runControl("clear")}
          >
            {busyAction === "clear" ? gt`Clearing…` : gt`Run /clear`}
          </Button>
        </div>
        {!canControl ? (
          <p className="text-muted-foreground">
            <T>This connection cannot change thread context.</T>
          </p>
        ) : null}
        {controlError === null ? null : (
          <p role="alert" className="text-destructive">
            {controlError}
          </p>
        )}
        {controlStatus === null ? null : (
          <p role="status" className="text-muted-foreground">
            {controlStatus}
          </p>
        )}
      </section>
    </div>
  );
}

function formatContextTimestamp(value: DateTime.Utc | string): string {
  return typeof value === "string" ? value : DateTime.formatIso(value);
}
