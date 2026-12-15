// 职责：Issue 详情的阻塞依赖编辑：展示前置阻塞项，按 key 增加或移除，并把整组 key 提交给 tracker。
// 边界：只调用 issues.update；环检测与作用域校验由服务端裁决，这里只展示原因并刷新列表。
// 不变量：提交的始终是完整 key 集合；失败保留草稿并回显原因；不可写时只读展示，不出现可用控件。
import type { EnvironmentId, IssueDetail, IssueRef } from "@n9tools/contracts";
import { squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages } from "gt-react";
import { CircleDashedIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";
import { PullRequestMetaRow } from "../pullRequest/PullRequestSummaryTab";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  issueBlockersAfterAdd,
  withoutIssueBlocker,
  ISSUE_BLOCKER_KEY_MAX_LENGTH,
} from "./issueWrite.logic";

export function IssueDependencies(props: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: IssueDetail;
  readonly allowed: boolean;
  readonly disabledReason: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blockers = props.detail.blockedBy ?? [];
  const keys = blockers.map((blocker) => blocker.key);
  const editable = props.allowed && props.detail.writable;

  const submit = async (next: ReadonlyArray<string>) => {
    if (!editable || busy) return;
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId: props.environmentId,
      input: { ...props.reference, blockedBy: next },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(
        readableFailure(squashAtomCommandFailure(result), m(msg("The tracker refused it."))),
      );
      return;
    }
    setDraft("");
    refreshIssueLists(props.environmentId);
  };

  const add = () => {
    const next = issueBlockersAfterAdd(keys, draft);
    if (next === null) {
      setError(m(msg("That list has too many blocking issues, or a key is too long.")));
      return;
    }
    if (next.length === keys.length) return;
    void submit(next);
  };

  return (
    <PullRequestMetaRow icon={<CircleDashedIcon className="size-3.5" />} label={gt`Blocked by`}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          {blockers.length === 0 ? (
            <span className="text-muted-foreground">
              <T context="no blockers">None</T>
            </span>
          ) : (
            blockers.map((blocker) => (
              <span
                key={blocker.key}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-muted/30 px-1.5 py-0.5 text-2xs"
              >
                <span className="font-medium">{blocker.displayKey}</span>
                <span className="max-w-40 truncate text-muted-foreground">{blocker.title}</span>
                <span
                  className={
                    blocker.state.category === "closed"
                      ? "text-success-foreground"
                      : "text-warning-foreground"
                  }
                >
                  {blocker.state.name}
                </span>
                {editable ? (
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-destructive"
                    aria-label={gt`Remove blocking issue ${{ key: blocker.displayKey }}`}
                    disabled={busy}
                    onClick={() => void submit(withoutIssueBlocker(keys, blocker.key))}
                  >
                    <XIcon aria-hidden className="size-2.5" />
                  </button>
                ) : null}
              </span>
            ))
          )}
        </span>
        {editable ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <Input
              size="compact"
              className="w-40"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                add();
              }}
              placeholder={gt`12, 15`}
              aria-label={gt`Issue keys that must close first`}
              maxLength={ISSUE_BLOCKER_KEY_MAX_LENGTH * 4}
              disabled={busy}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={busy || draft.trim().length === 0}
              onClick={add}
            >
              <T>Add</T>
            </Button>
          </span>
        ) : props.disabledReason === null || !props.detail.writable ? null : (
          <span className="text-2xs text-muted-foreground">{props.disabledReason}</span>
        )}
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </PullRequestMetaRow>
  );
}
