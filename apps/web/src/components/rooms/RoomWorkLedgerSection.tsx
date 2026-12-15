// 职责：按成员展示工作账本里的未完成事项：欠答复、等答复与收到的未回应移交。
// 边界：只渲染服务端派生的 RoomWorkLedger；不在客户端推断谁欠谁。
// 不变量：账本未加载时不说“全都追平了”；没有未完成事项的成员不显示；被移除成员不会出现。
import type { RoomMember, RoomWorkLedger, RoomWorkItem } from "@n9tools/contracts";
import { msg, T, useMessages } from "gt-react";

import { groupWorkLedger, type WorkLedgerGroup } from "./roomContext.logic";

const EMPTY_LEDGER: RoomWorkLedger = { items: [] };

export function RoomWorkLedgerSection(props: {
  readonly ledger: RoomWorkLedger | null;
  readonly members: ReadonlyArray<RoomMember>;
  readonly status: "loading" | "failed" | "ready";
}) {
  const m = useMessages();
  const groups = groupWorkLedger(props.ledger ?? EMPTY_LEDGER, props.members);
  const total = groups.reduce(
    (sum, group) => sum + group.owe.length + group.waiting.length + group.handoffs.length,
    0,
  );
  const nameOf = (memberId: string) =>
    props.members.find((member) => member.memberId === memberId)?.name ?? memberId;

  return (
    <section className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Unfinished work</T>
        </h3>
        {props.status === "ready" ? (
          <span className="text-xs text-muted-foreground">
            {m(msg`${{ count: total }} open items`)}
          </span>
        ) : null}
      </div>
      {props.status === "loading" ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Loading unfinished work…</T>
        </p>
      ) : props.status === "failed" ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Unfinished work could not be loaded.</T>
        </p>
      ) : groups.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>Everyone is caught up.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {groups.map((group) => (
            <li key={group.memberId} className="flex flex-col gap-1">
              <p className="font-medium text-xs">{group.name}</p>
              <WorkGroupList group={group} nameOf={nameOf} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function WorkGroupList(props: {
  readonly group: WorkLedgerGroup;
  readonly nameOf: (memberId: string) => string;
}) {
  const m = useMessages();
  const rows: Array<{
    readonly key: string;
    readonly kind: string;
    readonly items: ReadonlyArray<RoomWorkItem>;
  }> = [
    { key: "owe", kind: m(msg("Owes answers")), items: props.group.owe },
    { key: "waiting", kind: m(msg("Waiting for answers")), items: props.group.waiting },
    { key: "handoffs", kind: m(msg("Received handoffs")), items: props.group.handoffs },
  ];
  return (
    <>
      {rows.map((row) =>
        row.items.length === 0 ? null : (
          <div key={row.key} className="flex flex-col gap-0.5 ps-2">
            <p className="text-xs text-muted-foreground">
              {row.kind} ({row.items.length})
            </p>
            <ul className="flex flex-col gap-1">
              {row.items.map((item) => (
                <li key={`${item.kind}:${item.workId}`} className="flex flex-col">
                  <span className="whitespace-pre-wrap break-words text-xs">{item.summary}</span>
                  <span className="text-xs text-muted-foreground">
                    {m(msg`with ${{ member: props.nameOf(item.counterpartMemberId) }}`)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ),
      )}
    </>
  );
}
