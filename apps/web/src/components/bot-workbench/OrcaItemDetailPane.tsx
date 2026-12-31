import type { EnvironmentId, ScopedThreadRef } from "@n9tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ArrowUpRightIcon, Link2Icon } from "lucide-react";
import { useEffect } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { OrcaBotAvatar } from "./OrcaBotAvatar";
import { OrcaItemStatusIcon } from "./OrcaItemStatusIcon";
import {
  formatShortRelativeAge,
  useLiveMinuteNow,
  type WorkbenchItem,
  type WorkbenchItemLink,
} from "./types";

function statusLabel(status: WorkbenchItem["status"], gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "needs_you":
      return gt`Needs you`;
    case "working":
      return gt`In progress`;
    case "waiting":
      return gt`Waiting`;
    case "planned":
      return gt`Planned`;
    case "done":
      return gt`Done`;
    case "canceled":
      return gt`Canceled`;
  }
}

export function OrcaItemDetailPane(props: {
  readonly item: WorkbenchItem;
  readonly showOwner?: boolean | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly cwd?: string | undefined;
  readonly panelRoot?: string | undefined;
  readonly agentDirectories?: (() => ReadonlyArray<string>) | undefined;
  readonly onBack: () => void;
  readonly onOpenLink?: ((link: WorkbenchItemLink) => void) | undefined;
  readonly now?: number | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const now = useLiveMinuteNow(props.now);
  const { item, onBack } = props;
  const age = formatShortRelativeAge(item.lastActivityAt, now, m);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- handles Escape keyboard return from the in-place item detail pane
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      onBack();
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [ownerWindow, onBack]);

  return (
    <div
      data-testid="orca-item-detail-pane"
      className="@container/item-pane flex min-h-0 flex-1 flex-col"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <Button size="icon-xs" variant="ghost" aria-label={gt`Back`} onClick={props.onBack}>
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        <button
          type="button"
          className="cursor-pointer truncate text-xs font-medium text-muted-foreground hover:text-foreground"
          onClick={props.onBack}
        >
          <T>Home</T>
        </button>
        {props.showOwner === true ? (
          <span className="ml-auto flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <OrcaBotAvatar
              id={item.ownerBotId}
              name={item.ownerName}
              className="size-4 rounded-full text-4xs"
            />
            <span className="truncate">{item.ownerName}</span>
          </span>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3.5 @max-[288px]/item-pane:px-3">
        <div className="flex flex-col gap-2">
          <h2 className="font-semibold text-base leading-5.25 text-foreground break-words">
            {item.title}
          </h2>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-foreground/[0.04] px-2 py-0.5 text-foreground">
              <OrcaItemStatusIcon status={item.status} />
              <span>{statusLabel(item.status, gt)}</span>
            </span>
            <span className="@max-[360px]:hidden">
              #{item.number} · {item.chatTitle}
            </span>
            {age === null ? null : <span className="tabular-nums">{age}</span>}
          </div>
          {item.links.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {item.links.map((link) => (
                <button
                  key={`${link.kind}:${link.ref}`}
                  type="button"
                  className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-foreground/[0.035] px-2 py-0.5 text-xs text-foreground hover:bg-accent"
                  onClick={() => props.onOpenLink?.(link)}
                >
                  <Link2Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{link.label}</span>
                  <ArrowUpRightIcon
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {item.question !== null ? (
          <div className="rounded-xl border border-question-option-border bg-foreground/[0.035] px-4 py-3.5">
            <div className="flex items-center gap-1.5 text-xs font-medium text-agent-question-text">
              <span className="size-2 rounded-full bg-agent-question" aria-hidden="true" />
              <T>Needs you</T>
            </div>
            <div className="mt-2 text-sm leading-5 text-foreground">
              <ChatMarkdown
                text={item.question.text}
                cwd={props.cwd}
                panelRoot={props.panelRoot}
                agentDirectories={props.agentDirectories}
                threadRef={props.threadRef}
                environmentId={props.environmentId}
              />
            </div>
            {item.question.gist !== undefined ? (
              <p className="mt-1.5 text-xs text-muted-foreground">
                {gt`From ${{ name: item.question.gist }}`}
              </p>
            ) : null}
          </div>
        ) : null}

        {item.wait !== null ? (
          <div className="rounded-xl bg-foreground/[0.035] px-4 py-3.5 inset-ring inset-ring-border dark:bg-muted">
            <p className="text-xs font-medium text-muted-foreground">
              <T>Waiting on</T>
            </p>
            <p className="mt-1 text-sm text-foreground">{item.wait.text}</p>
          </div>
        ) : null}

        {item.description !== null && item.description !== item.question?.text ? (
          <div className="flex flex-col gap-1">
            <h3 className="text-xs font-medium text-muted-foreground">
              <T>Details</T>
            </h3>
            <div className="text-sm leading-5 text-foreground">
              <ChatMarkdown
                text={item.description}
                cwd={props.cwd}
                panelRoot={props.panelRoot}
                agentDirectories={props.agentDirectories}
                threadRef={props.threadRef}
                environmentId={props.environmentId}
              />
            </div>
          </div>
        ) : null}

        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg bg-foreground/[0.035] p-3 text-xs">
          <dt className="text-muted-foreground">
            <T>Chat</T>
          </dt>
          <dd className="truncate text-foreground">{item.chatTitle}</dd>
          <dt className="text-muted-foreground">
            <T>Owner</T>
          </dt>
          <dd className="truncate text-foreground">{item.ownerName}</dd>
          <dt className="text-muted-foreground">
            <T>Source</T>
          </dt>
          <dd className="text-foreground">
            {item.source === "persisted" ? (
              <T>Saved item</T>
            ) : item.source === "dispatch" ? (
              <T>Dispatch projection</T>
            ) : (
              <T>Live work ledger projection</T>
            )}
          </dd>
          {item.doneMeans !== null ? (
            <>
              <dt className="text-muted-foreground">
                <T>Done means</T>
              </dt>
              <dd className="break-words text-foreground">{item.doneMeans}</dd>
            </>
          ) : null}
        </dl>

        {item.source !== "persisted" ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              This item is projected live from current room and thread activity. Reply in the chat
              or open the linked thread to resolve it.
            </T>
          </p>
        ) : null}
      </div>
    </div>
  );
}
