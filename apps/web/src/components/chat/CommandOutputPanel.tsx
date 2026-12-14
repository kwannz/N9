import type { CommandOutputView } from "@t4tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t4tools/contracts";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t4tools/shared/terminalOutput";
import { T, Var } from "gt-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { InlineButton } from "../ui/button";

import { useTheme } from "../../hooks/useTheme";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import type { TurnItemSource } from "./timelineRowContext";

const FOLLOW_SLACK_PX = 8;
const LONG_OUTPUT_CHARS = 8_000;
const LONG_OUTPUT_LINES = 160;

function isLongCommandOutput(text: string): boolean {
  if (text.length > LONG_OUTPUT_CHARS) return true;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    lines += 1;
    if (lines > LONG_OUTPUT_LINES) return true;
  }
  return false;
}

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted, so collapsed rows and other threads receive nothing.
 */
export function CommandOutputPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  const { data, error } = useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const [outputExpanded, setOutputExpanded] = useState(false);
  const outputId = useId();
  const text = data?.output.text ?? "";
  const longOutput = isLongCommandOutput(text);
  const { resolvedTheme } = useTheme();

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });

  if (text.length === 0) {
    if (error) {
      return (
        <div className="text-destructive">
          <T>
            Couldn&apos;t load output: <Var>{error}</Var>
          </T>
        </div>
      );
    }
    if (data === null) {
      return (
        <div className="text-muted-foreground italic">
          <T>Loading output…</T>
        </div>
      );
    }
    return data.running ? null : (
      <div className="text-muted-foreground italic">
        <T>No output.</T>
      </div>
    );
  }
  const outputVisible = !longOutput || outputExpanded;
  // Parse after all hooks to preserve the text/theme compiler cache.
  const spans = outputVisible ? terminalOutputSpans(text, TERMINAL_PALETTES[resolvedTheme]) : [];
  const outputBody = (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        const element = event.currentTarget;
        followRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
      }}
      className="max-h-80 overflow-auto text-muted-foreground"
    >
      {data?.output.truncated ? (
        <div className="italic">
          <T>Earlier output not shown</T>
        </div>
      ) : null}
      {spans.map((span, index) =>
        span.style === null ? (
          span.text
        ) : (
          // Spans never reorder and are rebuilt on each update.
          // oxlint-disable-next-line react/no-array-index-key
          <span key={index} style={span.style}>
            {span.text}
          </span>
        ),
      )}
    </div>
  );
  if (!longOutput) return outputBody;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-command-output-collapsed={!outputExpanded}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <InlineButton
          aria-expanded={outputExpanded}
          aria-controls={outputId}
          onClick={() => setOutputExpanded((expanded) => !expanded)}
        >
          {outputExpanded ? <T>Hide full output</T> : <T>Show full output</T>}
        </InlineButton>
        <span className="text-muted-foreground">
          <T>Long command output folded</T>
        </span>
      </div>
      <div id={outputId} hidden={!outputExpanded}>
        {outputVisible ? outputBody : null}
      </div>
    </div>
  );
}
