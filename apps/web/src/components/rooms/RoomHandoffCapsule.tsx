// 职责：房间移交单的高信息胶囊：默认一行（做了什么、证据数、未决问题数、首个文件提交），展开看证据链与下一步。
// 边界：纯呈现契约里的 RoomTellHandoff 或摘要正文拆出的 done/nextStep；不解析正文里的其他结构。
// 不变量：胶囊永远只有一行；折叠时不隐藏任何未决问题；证据列表按原顺序完整展示。
import type { RoomEvidenceRef, RoomTellHandoff } from "@n9tools/contracts";
import { msg, plural, part, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, FileCode2Icon } from "lucide-react";

import { handoffCapsuleFacts, type HandoffCapsuleFacts } from "./roomTimeline.logic";

function CapsuleSummary(props: {
  readonly done: string;
  readonly facts: HandoffCapsuleFacts | null;
}) {
  const gt = useGT();
  return (
    <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs">
      <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{props.done}</span>
      {props.facts === null ? null : (
        <>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {gt`${{ count: props.facts.evidenceCount }} evidence`}
          </span>
          <span aria-hidden className="shrink-0 text-muted-foreground/50">
            ·
          </span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {gt`${plural(
              { count: props.facts.openAskCount },
              {
                one: part`${{ count: props.facts.openAskCount }} open ask`,
                other: part`${{ count: props.facts.openAskCount }} open asks`,
              },
            )}`}
          </span>
          {props.facts.sha7 === null ? null : (
            <>
              <span aria-hidden className="shrink-0 text-muted-foreground/50">
                ·
              </span>
              <code className="shrink-0 text-muted-foreground">{props.facts.sha7}</code>
            </>
          )}
        </>
      )}
    </summary>
  );
}

/** Stable React keys for handoff lists that may repeat a line; the order stays the source's. */
function uniqueKeys(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const count = seen.get(value) ?? 0;
    seen.set(value, count + 1);
    return count === 0 ? value : `${value}#${count}`;
  });
}

function evidenceLine(evidence: RoomEvidenceRef): string {
  if (evidence.kind === "file") return `${evidence.path} · ${evidence.commit.slice(0, 7)}`;
  if (evidence.kind === "workspace_file") {
    return evidence.line === undefined ? evidence.path : `${evidence.path}:${evidence.line}`;
  }
  if (evidence.kind === "message") {
    return `${evidence.threadId} · ${evidence.messageId}`;
  }
  return evidence.url;
}

/** A delivered handoff, collapsed to one line until someone opens the evidence. */
export function RoomHandoffCapsule(props: {
  readonly handoff: RoomTellHandoff;
  readonly onOpenFile?:
    | ((target: { readonly path: string; readonly line?: number | undefined }) => void)
    | undefined;
}) {
  const m = useMessages();
  const facts = handoffCapsuleFacts(props.handoff);
  const evidenceKeys = uniqueKeys(props.handoff.evidence.map(evidenceLine));
  const questionKeys = uniqueKeys(props.handoff.openQuestions);
  return (
    <details className="group rounded-md border border-border/60 bg-background/50 px-2 py-1">
      <CapsuleSummary done={props.handoff.done} facts={facts} />
      <div className="mt-1.5 flex flex-col gap-1 border-t border-border/50 pt-1.5 text-xs text-muted-foreground">
        <p className="whitespace-pre-wrap break-words">
          <span className="font-medium text-foreground">
            <T>Next step</T>
          </span>
          {": "}
          {props.handoff.nextStep}
        </p>
        {props.handoff.openQuestions.length === 0 ? null : (
          <div>
            <p className="font-medium text-foreground">
              <T>Open asks</T>
            </p>
            <ul className="mt-0.5 list-disc ps-4">
              {props.handoff.openQuestions.map((question, index) => (
                <li key={questionKeys[index]} className="whitespace-pre-wrap break-words">
                  {question}
                </li>
              ))}
            </ul>
          </div>
        )}
        {props.handoff.evidence.length === 0 ? null : (
          <div>
            <p className="font-medium text-foreground">
              <T>Evidence</T>
            </p>
            <ul className="mt-0.5 flex flex-col gap-1 ps-1">
              {props.handoff.evidence.map((evidence, index) => {
                const isFileEvidence =
                  evidence.kind === "file" || evidence.kind === "workspace_file";
                if (isFileEvidence && props.onOpenFile !== undefined) {
                  const line = evidence.kind === "workspace_file" ? evidence.line : undefined;
                  return (
                    <li key={evidenceKeys[index]}>
                      <button
                        type="button"
                        data-testid="room-evidence-file-chip"
                        className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() =>
                          props.onOpenFile?.({
                            path: evidence.path,
                            ...(line === undefined ? {} : { line }),
                          })
                        }
                      >
                        <FileCode2Icon
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="truncate">{evidenceLine(evidence)}</span>
                      </button>
                    </li>
                  );
                }
                return (
                  <li key={evidenceKeys[index]} className="break-all ps-3 list-disc">
                    <code>{evidenceLine(evidence)}</code>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {props.handoff.pin === undefined ? null : (
          <p className="whitespace-pre-wrap break-words">
            {m(msg`Pinned note: ${{ note: props.handoff.pin }}`)}
          </p>
        )}
      </div>
    </details>
  );
}

/** A conclusion unit the summary folded from a handoff: same capsule, without the evidence list. */
export function RoomHandoffSummaryCapsule(props: {
  readonly done: string;
  readonly nextStep: string | null;
}) {
  return (
    <details className="group rounded-md border border-border/60 bg-muted/20 px-2 py-1">
      <CapsuleSummary done={props.done} facts={null} />
      {props.nextStep === null ? null : (
        <p className="mt-1 border-t border-border/50 pt-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            <T>Next step</T>
          </span>
          {": "}
          {props.nextStep}
        </p>
      )}
    </details>
  );
}
