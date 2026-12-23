import {
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderRequestKind,
  type RuntimeRequestId,
} from "@n9tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { Fragment, memo, useId } from "react";
import { STOP_ASKING_IN_THREAD_LABEL } from "@n9tools/client-runtime/state/thread-requests";
import { EllipsisIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { composerFloatingLayerProps } from "./composerEventScope";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { Unresolved } from "~/i18n/messages";
import { approvalScopeCaption } from "./ComposerPendingApprovalActions.logic";

interface ComposerPendingApprovalActionsProps {
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  requestKind?: ProviderRequestKind | undefined;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  /** Set only where the request may also stop its thread from asking. */
  onStopAsking?: ((requestId: RuntimeRequestId) => Promise<unknown>) | undefined;
  /** Names the thread when the card is shown in another one. */
  stopAskingThreadTitle?: string | undefined;
}

const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "cancel",
    label: msg({ context: "verb, response to an approval request" })`Cancel`,
  },
  {
    decision: "decline",
    label: msg({ context: "verb, response to an approval request" })`Decline`,
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg({ context: "verb, response to an approval request" })`Approve`,
  },
] satisfies ReadonlyArray<Unresolved<ProviderApprovalOption>>;

export const ComposerPendingApprovalActions = memo(function ComposerPendingApprovalActions({
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  options: providerOptions,
  requestKind,
  onRespondToApproval,
  onStopAsking,
  stopAskingThreadTitle,
}: ComposerPendingApprovalActionsProps) {
  const gt = useGT();
  const stopAskingNoteId = useId();
  const m = useMessages();
  // Provider options carry server-authored labels; only the built-in defaults are translated.
  const options: ReadonlyArray<ProviderApprovalOption> =
    providerOptions ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const primaryOptions = options.filter(
    (option) => option.decision === "decline" || option.decision === "accept",
  );
  const moreOptions = options.filter(
    (option) => option.decision !== "decline" && option.decision !== "accept",
  );
  const scopeCaption = approvalScopeCaption(options, m, requestKind);

  return (
    <>
      {scopeCaption === null ? null : (
        <span
          data-approval-scope
          className="self-center text-2xs text-muted-foreground whitespace-nowrap"
        >
          {scopeCaption}
        </span>
      )}
      {primaryOptions.map((option) => {
        const buttonProps = {
          disabled: disabled || isResponding || !canRespond,
          "aria-description": option.warning,
          onClick: () => {
            if (!disabled && !isResponding && canRespond) {
              void onRespondToApproval(requestId, option.decision);
            }
          },
        };
        const content = (
          <>
            {option.warning ? <TriangleAlertIcon className="size-3 shrink-0" /> : null}
            <span>{option.label}</span>
          </>
        );
        const button = (
          <Button
            {...buttonProps}
            size="sm-multiline"
            variant={option.decision === "accept" ? "default" : "outline"}
          >
            {content}
          </Button>
        );
        return (
          <Fragment key={option.decision}>
            {option.warning ? (
              <SharedTooltipTrigger render={button} label={option.warning} />
            ) : (
              button
            )}
            {option.decision === "accept" && onStopAsking ? (
              // A grid item can shrink below the label's width, so a narrow card wraps the label.
              <span className="grid min-w-0">
                <Button
                  size="sm-multiline"
                  variant="outline"
                  disabled={disabled || isResponding || !canRespond}
                  aria-describedby={stopAskingNoteId}
                  onClick={() => void onStopAsking(requestId)}
                >
                  <span>{m(STOP_ASKING_IN_THREAD_LABEL)}</span>
                </Button>
              </span>
            ) : null}
          </Fragment>
        );
      })}
      {moreOptions.length > 0 ? (
        <Menu>
          <MenuTrigger
            disabled={disabled || isResponding || !canRespond}
            render={
              <Button size="icon-sm" variant="outline" aria-label={gt`More approval options`} />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
            {moreOptions.map((option) => {
              const item = (
                <MenuItem
                  key={option.decision}
                  disabled={disabled || isResponding || !canRespond}
                  aria-description={option.warning}
                  onClick={() => {
                    if (!disabled && !isResponding && canRespond)
                      void onRespondToApproval(requestId, option.decision);
                  }}
                >
                  {option.warning ? <TriangleAlertIcon className="size-3 text-warning" /> : null}
                  <span className="min-w-0 whitespace-normal wrap-break-word">{option.label}</span>
                </MenuItem>
              );
              return option.warning ? (
                <SharedTooltipTrigger key={option.decision} render={item} label={option.warning} />
              ) : (
                item
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
      {onStopAsking ? (
        <span
          id={stopAskingNoteId}
          className="min-w-0 basis-full text-2xs text-muted-foreground wrap-anywhere"
        >
          {stopAskingThreadTitle === undefined ? (
            <T>
              To stop asking, this thread switches to Full access. You can change it back in the
              permissions menu.
            </T>
          ) : (
            <T>
              To stop asking, <Var>{stopAskingThreadTitle}</Var> switches to Full access. You can
              change it back in that thread's permissions menu.
            </T>
          )}
        </span>
      ) : null}
    </>
  );
});
