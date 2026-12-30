import { T, useGT } from "gt-react";
import { CircleHelpIcon, ShieldIcon } from "lucide-react";
import { useState, type CSSProperties } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { OrcaBotAvatar } from "./OrcaBotAvatar";
import { OrcaItemStatusIcon } from "./OrcaItemStatusIcon";
import { OrcaPanelSection } from "./OrcaPanelChrome";
import {
  WORKBENCH_ITEM_DEFAULT_STALE_DAYS,
  WORKBENCH_ITEM_GROUP_IDS,
  WORKBENCH_ITEM_GROUP_ROWS,
  WORKBENCH_ITEM_GROUPS_FOLDED_BY_DEFAULT,
  filterWorkbenchItems,
  formatShortRelativeAge,
  groupWorkbenchItems,
  isWorkbenchItemFilterOn,
  type WorkbenchItem,
  type WorkbenchItemFilter,
  type WorkbenchItemGroupId,
  type WorkbenchNeedAsk,
} from "./types";

function groupLabel(groupId: WorkbenchItemGroupId, gt: ReturnType<typeof useGT>): string {
  switch (groupId) {
    case "needs_you":
      return gt`Needs you`;
    case "working":
      return gt`In progress`;
    case "waiting":
      return gt`Waiting`;
    case "planned":
      return gt`Planned`;
    case "snoozed":
      return gt`Snoozed`;
    case "stale":
      return gt`Stale`;
    case "closed":
      return gt`Closed`;
  }
}

function OrcaNeedAskRow(props: { readonly ask: WorkbenchNeedAsk }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const { ask } = props;
  const Icon = ask.kind === "question" ? CircleHelpIcon : ShieldIcon;

  const runPrimary = async () => {
    if (ask.primaryAction === undefined || busy) return;
    setBusy(true);
    await ask.primaryAction.onRun();
    setBusy(false);
  };

  return (
    <div
      data-testid={`orca-need-row-${ask.key}`}
      className="group/need relative flex min-w-0 items-center gap-2 rounded-sm px-2 py-1 hover:bg-accent"
    >
      <span className="flex h-5 w-4 shrink-0 items-center justify-center text-agent-question">
        <Icon className="size-3" aria-hidden="true" />
      </span>
      <PreviewCard>
        <PreviewCardTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring rounded-sm"
              onClick={() => void runPrimary()}
            />
          }
        >
          <span className="min-w-0 flex-1 truncate text-sm leading-5 text-foreground">
            {ask.title}
          </span>
        </PreviewCardTrigger>
        <PreviewCardPopup side="left" align="start" sideOffset={8} className="w-72">
          <div className="p-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-agent-question-text">
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                {ask.kind === "proposal" ? (
                  <T>Pending approval</T>
                ) : ask.kind === "question" ? (
                  <T>Question</T>
                ) : (
                  <T>Approval required</T>
                )}
              </span>
            </div>
            <p className="mt-1 font-medium text-sm text-foreground">{ask.title}</p>
            {ask.detail.length > 0 ? (
              <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                {ask.detail}
              </p>
            ) : null}
          </div>
        </PreviewCardPopup>
      </PreviewCard>
      {ask.primaryAction === undefined ? null : (
        <Button size="micro" variant="outline" disabled={busy} onClick={() => void runPrimary()}>
          {ask.primaryAction.actionKind === "approve" ? gt`Approve` : gt`Open`}
        </Button>
      )}
    </div>
  );
}

function OrcaItemRow(props: {
  readonly item: WorkbenchItem;
  readonly stale: boolean;
  readonly showOwnerFace: boolean;
  readonly now: number;
  readonly onOpen: (item: WorkbenchItem) => void;
}) {
  const gt = useGT();
  const { item } = props;
  const closed = item.status === "done" || item.status === "canceled";
  const age = formatShortRelativeAge(item.lastActivityAt, props.now);
  const question = !props.stale && item.status === "needs_you" ? item.question : null;
  const wait = item.status === "waiting" ? item.wait : null;
  const hasPreview = question !== null || wait !== null || item.description !== null;

  const rowButton = (
    <button
      type="button"
      data-bot-item-open=""
      className="flex min-w-0 flex-1 cursor-pointer items-start text-start outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring rounded-sm"
      onClick={() => props.onOpen(item)}
    >
      <span
        className="mr-1.5 shrink-0 font-mono text-2xs leading-5 text-muted-foreground tabular-nums"
        style={{ minWidth: "calc(var(--orca-item-number-chars, 2) * 1ch + 1ch)" }}
      >
        #{item.number}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm leading-5",
              closed ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {item.title}
          </span>
          {age === null ? null : (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums @max-[284px]:hidden">
              {age}
            </span>
          )}
        </span>
        {props.showOwnerFace ? (
          <span className="block truncate text-xs leading-4 text-muted-foreground">
            {item.ownerName}
            {item.chatTitle.length > 0 ? ` · ${item.chatTitle}` : ""}
          </span>
        ) : null}
      </span>
    </button>
  );

  return (
    <div
      role="listitem"
      data-bot-item={item.number}
      className="group/item relative flex min-w-0 items-start gap-2 rounded-sm px-2 py-1 hover:bg-accent"
    >
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        <OrcaItemStatusIcon status={item.status} stale={props.stale} />
      </span>
      {props.showOwnerFace ? (
        <span className="flex h-5 shrink-0 items-center">
          <OrcaBotAvatar
            id={item.ownerBotId}
            name={item.ownerName}
            className="size-4 rounded-full text-4xs"
          />
        </span>
      ) : null}
      {hasPreview ? (
        <PreviewCard>
          <PreviewCardTrigger render={rowButton} />
          <PreviewCardPopup side="left" align="start" sideOffset={8} className="w-72">
            <div className="p-3">
              <p className="font-medium text-sm text-foreground">{item.title}</p>
              {question !== null ? (
                <div className="mt-2 rounded-lg border border-question-option-border bg-foreground/[0.035] p-2">
                  <p className="text-xs font-medium text-agent-question-text">{gt`Needs you`}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-xs text-foreground">
                    {question.text}
                  </p>
                </div>
              ) : wait !== null ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {gt`Waiting on ${{ target: wait.text }}`}
                </p>
              ) : item.description !== null ? (
                <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                  {item.description}
                </p>
              ) : null}
            </div>
          </PreviewCardPopup>
        </PreviewCard>
      ) : (
        rowButton
      )}
    </div>
  );
}

export function OrcaItemsList(props: {
  readonly asks: readonly WorkbenchNeedAsk[];
  readonly items: readonly WorkbenchItem[];
  readonly filter: WorkbenchItemFilter;
  readonly showOwnerFace?: boolean | undefined;
  readonly onOpenItem: (item: WorkbenchItem) => void;
  readonly now?: number | undefined;
}) {
  const gt = useGT();
  const [mountedNow] = useState(() => Date.now());
  const now = props.now ?? mountedNow;
  const [foldedOverrides, setFoldedOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const [expandedGroups, setExpandedGroups] = useState<Readonly<Record<string, boolean>>>({});

  const filteredAsks =
    props.filter.botIds === null
      ? props.asks
      : props.asks.filter((ask) => ask.botId !== null && props.filter.botIds!.includes(ask.botId));

  const filteredItems = filterWorkbenchItems(props.items, props.filter);
  const grouped = groupWorkbenchItems(filteredItems, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, now);

  const maxNumber = filteredItems.reduce((max, item) => Math.max(max, item.number), 1);
  const numberChars = String(maxNumber).length;
  const listStyle = { "--orca-item-number-chars": numberChars } as CSSProperties;

  const isGroupOpen = (groupId: WorkbenchItemGroupId): boolean => {
    const override = foldedOverrides[groupId];
    if (override !== undefined) return override;
    return !WORKBENCH_ITEM_GROUPS_FOLDED_BY_DEFAULT.has(groupId);
  };

  const setGroupOpen = (groupId: WorkbenchItemGroupId, open: boolean) => {
    setFoldedOverrides((current) => ({ ...current, [groupId]: open }));
  };

  const hasAnyContent =
    filteredAsks.length > 0 ||
    WORKBENCH_ITEM_GROUP_IDS.some((groupId) => grouped[groupId].length > 0);
  const filterOn = isWorkbenchItemFilterOn(props.filter);

  if (!hasAnyContent) {
    return (
      <div className="px-2 py-6 text-center">
        <p className="text-xs text-muted-foreground">
          {filterOn ? (
            <T>No items match the current filter.</T>
          ) : (
            <T>Nothing waiting right now. Active asks, approvals, and work items appear here.</T>
          )}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="orca-items-list" className="flex flex-col gap-3" style={listStyle}>
      {WORKBENCH_ITEM_GROUP_IDS.map((groupId) => {
        const rows = grouped[groupId];
        const isNeedsYou = groupId === "needs_you";
        const totalCount = rows.length + (isNeedsYou ? filteredAsks.length : 0);
        if (totalCount === 0) return null;

        const open = isGroupOpen(groupId);
        const expanded = expandedGroups[groupId] === true;
        const visibleRows = expanded ? rows : rows.slice(0, WORKBENCH_ITEM_GROUP_ROWS);
        const hiddenCount = rows.length - visibleRows.length;

        return (
          <OrcaPanelSection
            key={groupId}
            title={groupLabel(groupId, gt)}
            summary={!open ? totalCount : undefined}
            fold={{ open, onOpenChange: (next) => setGroupOpen(groupId, next) }}
            folded={
              isNeedsYou && filteredAsks.length > 0 ? (
                <div role="list" className="flex flex-col">
                  {filteredAsks.map((ask) => (
                    <OrcaNeedAskRow key={ask.key} ask={ask} />
                  ))}
                </div>
              ) : undefined
            }
          >
            <div role="list" className="flex flex-col">
              {isNeedsYou
                ? filteredAsks.map((ask) => <OrcaNeedAskRow key={ask.key} ask={ask} />)
                : null}
              {visibleRows.map((item) => (
                <OrcaItemRow
                  key={item.uid}
                  item={item}
                  stale={groupId === "stale"}
                  showOwnerFace={props.showOwnerFace === true}
                  now={now}
                  onOpen={props.onOpenItem}
                />
              ))}
              {hiddenCount > 0 ? (
                <button
                  type="button"
                  className="mt-0.5 cursor-pointer self-start rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => setExpandedGroups((current) => ({ ...current, [groupId]: true }))}
                >
                  {gt`Show ${{ count: hiddenCount }} more`}
                </button>
              ) : null}
            </div>
          </OrcaPanelSection>
        );
      })}
    </div>
  );
}
