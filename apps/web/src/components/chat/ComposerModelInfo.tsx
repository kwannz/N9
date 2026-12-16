import type { ContextWindowSnapshot } from "@n9tools/client-runtime/state/context-window";
import type { EnvironmentId, ProviderInstanceId } from "@n9tools/contracts";
import { T, useGT } from "gt-react";
import { GaugeIcon } from "lucide-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useServerConfigs } from "../../state/entities";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { getDisplayModelName } from "./providerIconUtils";
import { ThreadDetailsUsage, UsageRow } from "./ThreadDetailsUsage";

/** A small window on the composer that names the agent's provider and model and shows what the API has reported. */
export function ComposerModelInfo(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly size: ComposerControlSize;
}) {
  const gt = useGT();
  return (
    <Popover>
      <SharedTooltipTrigger
        label={gt`Model and API usage`}
        render={
          <PopoverTrigger
            render={
              <ComposerControl
                size={props.size}
                aria-label={gt`Model and API usage`}
                data-composer-model-info
              />
            }
          />
        }
      >
        <ComposerControlIcon icon={GaugeIcon} size={props.size} />
      </SharedTooltipTrigger>
      <PopoverPopup side="top" align="start" width="md" padding="compact">
        <ModelInfoContent {...props} />
      </PopoverPopup>
    </Popover>
  );
}

// Mounted only while open, so the composer does not follow server config changes.
function ModelInfoContent(props: Parameters<typeof ComposerModelInfo>[0]) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const serverConfigs = useServerConfigs();
  const entry = props.instanceEntries.find(
    (candidate) => candidate.instanceId === props.instanceId,
  );
  const model = entry?.models.find((candidate) => candidate.slug === props.model);
  const usage = props.contextWindow;
  const tokens = (value: number | null) => formatContextWindowTokens(value, locale);
  const seconds = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    maximumFractionDigits: 1,
  });
  const lastTurn = [
    usage?.lastInputTokens == null ? null : gt`${{ count: tokens(usage.lastInputTokens) }} in`,
    usage?.lastOutputTokens == null ? null : gt`${{ count: tokens(usage.lastOutputTokens) }} out`,
    usage?.durationMs == null ? null : seconds.format(usage.durationMs / 1000),
    usage?.cost == null
      ? null
      : new Intl.NumberFormat(locale, {
          style: "currency",
          currency: usage.cost.currency,
          maximumFractionDigits: 4,
        }).format(usage.cost.amount),
  ].filter((part) => part !== null);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 flex-col gap-0.5 px-2.5">
        <PopoverTitle>{model ? getDisplayModelName(model) : props.model}</PopoverTitle>
        <span className="truncate text-muted-foreground text-xs">
          {entry?.displayName ?? props.instanceId}
        </span>
      </div>
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {usage === null ? null : (
          <UsageRow
            label={gt`Context`}
            fill={usage.usedPercentage}
            tone={
              (usage.usedPercentage ?? 0) >= 90
                ? "error"
                : (usage.usedPercentage ?? 0) >= 75
                  ? "warning"
                  : null
            }
            value={
              usage.maxTokens == null
                ? tokens(usage.usedTokens)
                : `${tokens(usage.usedTokens)} / ${tokens(usage.maxTokens)}`
            }
            tooltip={gt`Tokens the conversation holds in the model's context window.`}
          />
        )}
        {lastTurn.length === 0 ? null : (
          <UsageRow
            label={gt`Last turn`}
            fill={null}
            tone={null}
            value={lastTurn.join(" · ")}
            tooltip={gt`Tokens, time and cost the provider reported for the latest turn.`}
          />
        )}
      </div>
      {usage === null && lastTurn.length === 0 ? (
        <p className="px-2.5 text-muted-foreground text-xs">
          <T>The provider reports usage after the first turn.</T>
        </p>
      ) : null}
      <ThreadDetailsUsage
        environmentId={props.environmentId}
        providerInstanceId={props.instanceId}
        model={props.model}
        providers={props.instanceEntries.map((candidate) => candidate.snapshot)}
        sources={serverConfigs.get(props.environmentId)?.usageLimitSources ?? []}
      />
    </div>
  );
}
