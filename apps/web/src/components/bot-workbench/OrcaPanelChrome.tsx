import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, ListFilterIcon, SettingsIcon } from "lucide-react";
import { useId, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  isWorkbenchItemFilterOn,
  type WorkbenchItemFilter,
  type WorkbenchSidebarMemberFace,
} from "./types";

export interface OrcaPanelFold {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function OrcaPanelSectionHeader(props: {
  readonly title: string;
  readonly fold?: OrcaPanelFold | undefined;
  readonly bodyId?: string | undefined;
  readonly summary?: ReactNode | undefined;
  readonly actions?: ReactNode | undefined;
  readonly live?: ReactNode | undefined;
}) {
  const titleId = useId();
  const summaryId = useId();
  return (
    <div className="group/section relative flex h-7 min-w-0 items-center gap-1 px-2">
      {props.fold === undefined ? null : (
        <button
          type="button"
          aria-labelledby={props.summary ? `${titleId} ${summaryId}` : titleId}
          aria-expanded={props.fold.open}
          aria-controls={props.bodyId}
          className="peer absolute inset-0 cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={(event) => {
            props.fold?.onOpenChange(!props.fold.open);
            if (event.detail > 0) {
              event.currentTarget.blur();
            }
          }}
        />
      )}
      <h3
        id={titleId}
        className="pointer-events-none min-w-0 truncate font-semibold text-xs text-muted-foreground/80 select-none"
      >
        {props.title}
      </h3>
      {props.summary ? (
        <span
          id={summaryId}
          className="pointer-events-none shrink-0 text-xs text-muted-foreground tabular-nums"
        >
          {props.summary}
        </span>
      ) : null}
      {props.fold === undefined ? null : props.fold.open ? (
        <ChevronDownIcon
          className="pointer-events-none size-3 shrink-0 text-muted-foreground/80"
          aria-hidden="true"
        />
      ) : (
        <ChevronRightIcon
          className="pointer-events-none size-3 shrink-0 text-muted-foreground/80"
          aria-hidden="true"
        />
      )}
      {props.actions || props.live ? (
        <span className="relative ml-auto flex shrink-0 items-center gap-0.5">
          {props.actions ? (
            <span className="invisible flex items-center gap-0.5 group-focus-within/section:visible group-hover/section:visible">
              {props.actions}
            </span>
          ) : null}
          {props.live}
        </span>
      ) : null}
    </div>
  );
}

export function OrcaPanelSection(props: {
  readonly title: string;
  readonly fold?: OrcaPanelFold | undefined;
  readonly summary?: ReactNode | undefined;
  readonly actions?: ReactNode | undefined;
  readonly live?: ReactNode | undefined;
  readonly folded?: ReactNode | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const bodyId = useId();
  const open = props.fold?.open ?? true;
  return (
    <section className={cn("flex flex-col gap-0.5", props.className)}>
      <OrcaPanelSectionHeader
        title={props.title}
        fold={props.fold}
        bodyId={bodyId}
        summary={props.summary}
        actions={props.actions}
        live={props.live}
      />
      {open ? (
        <div id={bodyId} className="flex flex-col">
          {props.children}
        </div>
      ) : props.folded ? (
        <div className="flex flex-col">{props.folded}</div>
      ) : null}
    </section>
  );
}

export function OrcaItemsFilterMenu(props: {
  readonly filter: WorkbenchItemFilter;
  readonly onFilterChange: (next: WorkbenchItemFilter) => void;
  readonly members?: readonly {
    readonly botId: string;
    readonly name: string;
    readonly openCount: number;
  }[];
}) {
  const gt = useGT();
  const active = isWorkbenchItemFilterOn(props.filter);
  const label = gt`Filter items`;

  const toggleMember = (botId: string) => {
    const current = props.filter.botIds;
    if (current === null) {
      props.onFilterChange({ ...props.filter, botIds: [botId] });
      return;
    }
    const next = current.includes(botId)
      ? current.filter((id) => id !== botId)
      : [...current, botId];
    props.onFilterChange({ ...props.filter, botIds: next.length === 0 ? null : next });
  };

  return (
    <Menu>
      <SharedTooltipTrigger
        label={label}
        side="bottom"
        render={
          <MenuTrigger
            render={
              <Button variant="ghost" size="icon-sm" aria-label={label}>
                <span className="relative flex items-center justify-center">
                  <ListFilterIcon className="size-4" aria-hidden="true" />
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-agent-question"
                    />
                  ) : null}
                </span>
              </Button>
            }
          />
        }
      />
      <MenuPopup align="end">
        <MenuCheckboxItem
          checked={props.filter.needsYou}
          onCheckedChange={(checked) =>
            props.onFilterChange({ ...props.filter, needsYou: Boolean(checked) })
          }
        >
          <T>Needs you only</T>
        </MenuCheckboxItem>
        {props.members !== undefined && props.members.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>Members</T>
              </MenuGroupLabel>
              {props.members.map((member) => {
                const checked =
                  props.filter.botIds !== null && props.filter.botIds.includes(member.botId);
                return (
                  <MenuCheckboxItem
                    key={member.botId}
                    checked={checked}
                    onCheckedChange={() => toggleMember(member.botId)}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-3">
                      <span className="truncate">{member.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {member.openCount}
                      </span>
                    </span>
                  </MenuCheckboxItem>
                );
              })}
            </MenuGroup>
          </>
        ) : null}
        {active ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => props.onFilterChange({ botIds: null, needsYou: false })}>
              <T>Clear filter</T>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function OrcaBotPanelHeader(props: {
  readonly needsYouCount: number;
  readonly filter?: ReactNode | undefined;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const settingsLabel = gt`Bot settings`;

  return (
    <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-background px-2 pt-1 pb-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-semibold text-xs text-muted-foreground select-none">
          <T>Items</T>
        </span>
        {props.needsYouCount > 0 ? (
          <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-agent-question/15 px-1 font-medium text-3xs text-agent-question-text tabular-nums">
            {props.needsYouCount}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {props.filter}
        <SharedTooltipTrigger
          label={settingsLabel}
          side="bottom"
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={settingsLabel}
              data-bot-panel-gear=""
              onClick={props.onOpenSettings}
            />
          }
        >
          <SettingsIcon aria-hidden="true" />
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}

export interface OrcaGroupHeaderMember extends WorkbenchSidebarMemberFace {
  readonly memberId: string;
  readonly botId: string | null;
  readonly statusLabel: string;
}

export function OrcaGroupPanelHeader(props: {
  readonly needsYouCount: number;
  readonly filter?: ReactNode | undefined;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const settingsLabel = gt`Group settings`;

  return (
    <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-background px-2 pt-1 pb-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate font-semibold text-xs text-muted-foreground select-none">
          <T>Items</T>
        </span>
        {props.needsYouCount > 0 ? (
          <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-agent-question/15 px-1 font-medium text-3xs text-agent-question-text tabular-nums">
            {props.needsYouCount}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {props.filter}
        <SharedTooltipTrigger
          label={settingsLabel}
          side="bottom"
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={settingsLabel}
              data-group-panel-gear=""
              onClick={props.onOpenSettings}
            />
          }
        >
          <SettingsIcon aria-hidden="true" />
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}
