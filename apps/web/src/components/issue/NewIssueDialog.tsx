// 职责：新建本地 Issue 的对话框：选择可创建的 scope，填写标题、正文、标签、负责人与阻塞依赖。
// 边界：只调用 issues.create 并刷新列表；scope 的可创建性由列表结果的 tracker 能力决定。
// 不变量：空标题或非法 token 不提交；提交中禁用；成功后关闭并把焦点交给新 Issue。
import type { IssueCreateResult } from "@n9tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";

import { squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import {
  ISSUE_CREATE_ASSIGNEE_MAX,
  ISSUE_CREATE_BLOCKER_MAX,
  ISSUE_CREATE_LABEL_MAX,
  ISSUE_BLOCKER_KEY_MAX_LENGTH,
  ISSUE_TOKEN_MAX_LENGTH,
  parseIssueTokens,
  type CreatableIssueScope,
} from "./issueWrite.logic";

const scopeValue = (scope: CreatableIssueScope, index: number): string =>
  `${index}:${scope.environmentId}:${scope.projectId}:${scope.tracker}:${scope.host ?? ""}:${scope.scope}`;

export function NewIssueDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly scopes: ReadonlyArray<CreatableIssueScope>;
  readonly scopeLabel: (scope: CreatableIssueScope) => string;
  readonly onCreated: (scope: CreatableIssueScope, result: IssueCreateResult) => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const index = props.scopes.findIndex((scope, at) => scopeValue(scope, at) === chosen);
  const scope = props.scopes[index >= 0 ? index : 0];
  if (scope === undefined) return null;
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-lg">
        <NewIssueForm
          key={scopeValue(scope, index >= 0 ? index : 0)}
          scopes={props.scopes}
          scope={scope}
          scopeLabel={props.scopeLabel}
          onScopeChange={setChosen}
          onOpenChange={props.onOpenChange}
          onCreated={props.onCreated}
        />
      </DialogPopup>
    </Dialog>
  );
}

function NewIssueForm(props: {
  readonly scopes: ReadonlyArray<CreatableIssueScope>;
  readonly scope: CreatableIssueScope;
  readonly scopeLabel: (scope: CreatableIssueScope) => string;
  readonly onScopeChange: (value: string | null) => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (scope: CreatableIssueScope, result: IssueCreateResult) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(issueEnvironment.create.permissionAtom(props.scope.environmentId));
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [labelsText, setLabelsText] = useState("");
  const [assigneesText, setAssigneesText] = useState("");
  const [blockersText, setBlockersText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const labels = parseIssueTokens(labelsText, {
    maxItems: ISSUE_CREATE_LABEL_MAX,
    maxLength: ISSUE_TOKEN_MAX_LENGTH,
  });
  const assignees = parseIssueTokens(assigneesText, {
    maxItems: ISSUE_CREATE_ASSIGNEE_MAX,
    maxLength: ISSUE_TOKEN_MAX_LENGTH,
  });
  const blockers = parseIssueTokens(blockersText, {
    maxItems: ISSUE_CREATE_BLOCKER_MAX,
    maxLength: ISSUE_BLOCKER_KEY_MAX_LENGTH,
  });
  const valuesValid = labels.valid && assignees.valid && blockers.valid;
  const canSubmit = canCreate && title.trim().length > 0 && valuesValid && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId: props.scope.environmentId,
      input: {
        projectId: props.scope.projectId,
        tracker: props.scope.tracker,
        ...(props.scope.host === undefined ? {} : { host: props.scope.host }),
        scope: props.scope.scope,
        title: title.trim(),
        body,
        labels: labels.values,
        assignees: assignees.values,
        ...(blockers.values.length === 0 ? {} : { blockedBy: blockers.values }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(
        readableFailure(squashAtomCommandFailure(result), m(msg("The tracker refused it."))),
      );
      return;
    }
    refreshIssueLists(props.scope.environmentId);
    props.onCreated(props.scope, result.value);
    props.onOpenChange(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>New issue</T>
        </DialogTitle>
        <DialogDescription>
          {gt`File an issue in ${{ scope: props.scopeLabel(props.scope) }}.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id="new-issue-form"
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {props.scopes.length <= 1 ? null : (
            <div className="grid gap-1.5">
              <Label>
                <T>Tracker scope</T>
              </Label>
              <Select
                value={scopeValue(props.scope, props.scopes.indexOf(props.scope))}
                onValueChange={(value) => props.onScopeChange(value)}
              >
                <SelectTrigger size="compact" className="w-full" aria-label={gt`Tracker scope`}>
                  <SelectValue>{props.scopeLabel(props.scope)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {props.scopes.map((scope, index) => (
                    <SelectItem key={scopeValue(scope, index)} value={scopeValue(scope, index)}>
                      {props.scopeLabel(scope)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor="new-issue-title">
              <T>Title</T>
            </Label>
            <Input
              id="new-issue-title"
              autoFocus
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={gt`What needs to happen?`}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="new-issue-body">
              <T>Description</T>
            </Label>
            <Textarea
              id="new-issue-body"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder={gt`Markdown is fine.`}
              rows={6}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="new-issue-labels">
              <T>Labels</T>
            </Label>
            <Input
              id="new-issue-labels"
              value={labelsText}
              onChange={(event) => setLabelsText(event.target.value)}
              placeholder={gt`bug, frontend`}
            />
            {labels.valid ? null : (
              <p className="text-xs text-destructive">
                <T>Too many labels, or one is too long.</T>
              </p>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="new-issue-assignees">
              <T>Assignees</T>
            </Label>
            <Input
              id="new-issue-assignees"
              value={assigneesText}
              onChange={(event) => setAssigneesText(event.target.value)}
              placeholder={gt`one login per comma`}
            />
            {assignees.valid ? null : (
              <p className="text-xs text-destructive">
                <T>Too many assignees, or one is too long.</T>
              </p>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="new-issue-blockers">
              <T>Blocked by</T>
            </Label>
            <Input
              id="new-issue-blockers"
              value={blockersText}
              onChange={(event) => setBlockersText(event.target.value)}
              placeholder={gt`issue keys in this scope, such as 12, 15`}
            />
            {blockers.valid ? null : (
              <p className="text-xs text-destructive">
                <T>Too many blockers, or one key is too long.</T>
              </p>
            )}
          </div>
        </form>
        {error === null ? null : (
          <p role="alert" className="mt-3 text-xs text-destructive">
            {error}
          </p>
        )}
        {canCreate ? null : (
          <p className="mt-3 text-xs text-muted-foreground">
            <T>This connection cannot file issues here. Reconnect with write access.</T>
          </p>
        )}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={() => props.onOpenChange(false)}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form="new-issue-form" disabled={!canSubmit}>
          <T>Create issue</T>
        </Button>
      </DialogFooter>
    </>
  );
}
