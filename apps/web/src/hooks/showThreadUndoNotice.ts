// 职责：线程操作的全局撤回条与 4s 宽限期收口，包括延迟删除线程的零副作用撤回。
// 边界：只管理通知、claim 与单一超时计时器；真正的撤销/提交动作由调用方注入，不发 RPC。
// 不变量：回执计时由 @n9tools/shared/coyoteUndo 驱动，每个通知组到点提交一次，撤回后永不提交；
//   撤回被拒绝时条目原样放回并重新计时，仍只提交一次。
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import { msg, plural, part, type Msg } from "gt-react";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m, type MessageResolver } from "../i18n/messages";
import { shortcutLabelForCommand } from "../keybindings";
import { announce, cancelAnnouncement } from "../lib/announce";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";
import * as ThreadUndo from "@n9tools/client-runtime/state/thread-undo";
import {
  advanceCoyoteUndo,
  idleCoyoteUndo,
  type CoyoteUndoState,
} from "@n9tools/shared/coyoteUndo";
import { COYOTE_UNDO_GRACE_MS } from "./useCoyoteUndo";

type UndoResult =
  | AtomCommandResult<unknown, unknown>
  | { readonly _tag: "Refused"; readonly message: string };

type UndoOptions = {
  action: "Settled" | "Snoozed" | "Unpinned" | "Archived" | "Discarded" | "Deleted";
  /** `Refused` changed nothing: the notice comes back for another try with a new grace period. */
  undo: () => Promise<UndoResult>;
  failureTitle: string;
  claim: ReturnType<typeof ThreadUndo.begin>;
  commit?: () => void;
};

type UndoNotice = {
  action: UndoOptions["action"];
  count: number;
  undo: () => Promise<void>;
};

export const useThreadUndoNotice = create<{ notice: UndoNotice | null }>(() => ({ notice: null }));

const SUMMARY = {
  Settled: ({ count }: { count: number }) =>
    msg`Settled ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Snoozed: ({ count }: { count: number }) =>
    msg`Snoozed ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Unpinned: ({ count }: { count: number }) =>
    msg`Unpinned ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Archived: ({ count }: { count: number }) =>
    msg`Archived ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Discarded: ({ count }: { count: number }) =>
    msg`Discarded ${plural(
      { count },
      {
        one: part`${{ count }} draft`,
        other: part`${{ count }} drafts`,
      },
    )}`,
  Deleted: ({ count }: { count: number }) =>
    msg`Deleted ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
} satisfies Record<UndoOptions["action"], (values: { count: number }) => string | Msg>;

const UNDONE = {
  Settled: ({ count }: { count: number }) =>
    msg`Undid settle of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Snoozed: ({ count }: { count: number }) =>
    msg`Undid snooze of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Unpinned: ({ count }: { count: number }) =>
    msg`Undid unpin of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Archived: ({ count }: { count: number }) =>
    msg`Undid archive of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Discarded: ({ count }: { count: number }) =>
    msg`Undid discard of ${plural(
      { count },
      {
        one: part`${{ count }} draft`,
        other: part`${{ count }} drafts`,
      },
    )}`,
  Deleted: ({ count }: { count: number }) =>
    msg`Undid delete of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
} satisfies Record<UndoOptions["action"], (values: { count: number }) => string | Msg>;

function threadUndoNoticeSummary(notice: Pick<UndoNotice, "action" | "count">): string {
  return m(SUMMARY[notice.action]({ count: notice.count }));
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function threadUndoLabel(
  keybindings: Parameters<typeof shortcutLabelForCommand>[0],
  resolve: MessageResolver = m,
) {
  const shortcut = shortcutLabelForCommand(keybindings, "thread.undo");
  return shortcut ? resolve(msg`${{ shortcut }} to undo`) : resolve(msg("Undo"));
}

let announcedSummary: string | null = null;

// A live region that mounts already filled is skipped by screen readers, and settling
// usually moves focus to the next thread at the same moment, so the notice is announced
// separately from the alert that shows it.
function setNotice(notice: UndoNotice | null) {
  useThreadUndoNotice.setState({ notice });
  const summary = notice ? threadUndoNoticeSummary(notice) : null;
  if (summary === announcedSummary) return;
  announcedSummary = summary;
  if (summary) {
    const label = threadUndoLabel(appAtomRegistry.get(primaryServerKeybindingsAtom));
    announce(m(msg`${{ summary }}, ${{ label }}`), "thread-undo-notice");
  } else {
    cancelAnnouncement("thread-undo-notice");
  }
}

let liveUndos: UndoOptions[] = [];
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let expirySequence = 0;
let expiryState: CoyoteUndoState<number> = idleCoyoteUndo<number>();

function resetExpiry() {
  if (expiryTimer !== undefined) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  expiryState = advanceCoyoteUndo(expiryState, { kind: "reset" }).state;
}

function expireLiveUndos() {
  const expired = liveUndos;
  liveUndos = [];
  for (const { claim, commit } of expired) {
    claim.finish();
    commit?.();
  }
  refreshNotice();
}

function armExpiry() {
  if (expiryTimer !== undefined) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  expirySequence += 1;
  const token = expirySequence;
  const armed = advanceCoyoteUndo(expiryState, {
    kind: "arm",
    action: token,
    graceMs: COYOTE_UNDO_GRACE_MS,
  });
  expiryState = armed.state;
  if (armed.commit !== null) {
    expireLiveUndos();
    return;
  }
  expiryTimer = setTimeout(() => {
    expiryTimer = undefined;
    const elapsed = advanceCoyoteUndo(expiryState, {
      kind: "elapse",
      elapsedMs: COYOTE_UNDO_GRACE_MS,
    });
    expiryState = elapsed.state;
    if (elapsed.commit === token) expireLiveUndos();
  }, COYOTE_UNDO_GRACE_MS);
}
// A new notice owns mod+z even inside a text field, until the user presses
// another key or edits text. After that, mod+z is the field's own undo again.
let shortcutClaimed = false;

function refreshNotice() {
  const stale = liveUndos.filter(({ claim }) => !claim.isCurrent());
  liveUndos = liveUndos.filter((entry) => !stale.includes(entry));
  for (const entry of stale) entry.commit?.();
  const latest = liveUndos.at(-1);
  if (!latest) {
    resetExpiry();
    setNotice(null);
    return;
  }
  const group: UndoOptions[] = [];
  for (let index = liveUndos.length - 1; index >= 0; index--) {
    const entry = liveUndos[index]!;
    if (entry.action !== latest.action) break;
    group.push(entry);
  }
  setNotice({
    action: latest.action,
    count: group.length,
    undo: async () => {
      const current = group.filter((entry) => liveUndos.includes(entry) && entry.claim.isCurrent());
      if (current.length === 0) return;
      // Remove before awaiting to prevent repeated actions restoring a group twice.
      liveUndos = liveUndos.filter((entry) => !group.includes(entry));
      refreshNotice();
      let undone = 0;
      const refused: UndoOptions[] = [];
      await Promise.all(
        current.map(async (entry) => {
          const { undo, failureTitle, claim } = entry;
          const reportFailure = (error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: failureTitle,
                description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
              }),
            );
          };
          try {
            const result = await undo();
            if (result._tag === "Refused") {
              reportFailure(new Error(result.message));
              refused.push(entry);
              return;
            }
            claim.finish();
            if (result._tag === "Success") undone++;
            else if (!isAtomCommandInterrupted(result)) {
              reportFailure(squashAtomCommandFailure(result));
            }
          } catch (error) {
            claim.finish();
            reportFailure(error);
          }
        }),
      );
      if (refused.length > 0) {
        // The group runs newest first. A claim replaced meanwhile is committed by the refresh.
        liveUndos.push(...group.filter((entry) => refused.includes(entry)).reverse());
        refreshNotice();
        if (liveUndos.length > 0) armExpiry();
      }
      // Failures already raise a toast, so only what was actually restored is spoken.
      if (undone > 0) {
        announce(m(UNDONE[latest.action]({ count: undone })));
      }
    },
  });
}

ThreadUndo.subscribe(refreshNotice);

export function undoLatestThreadAction(): boolean {
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) return false;
  void notice.undo();
  return true;
}

/** Whether mod+z should undo the notice's actions even while a text field is focused. */
export function threadUndoClaimsShortcut(): boolean {
  return shortcutClaimed && useThreadUndoNotice.getState().notice !== null;
}

/** Called on any other keypress or text edit; hands mod+z back to text fields. */
export function releaseThreadUndoShortcut() {
  shortcutClaimed = false;
}

/** Shows one compact confirmation for the currently undoable thread actions. */
export function showThreadUndoNotice(options: UndoOptions) {
  if (!options.claim.isCurrent()) return;
  liveUndos.push(options);
  shortcutClaimed = true;
  refreshNotice();
  if (liveUndos.length > 0) armExpiry();
}
