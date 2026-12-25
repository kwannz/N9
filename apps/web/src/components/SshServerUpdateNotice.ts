// 职责：SSH 主机因仍有任务在运行而推迟更新时通知用户，并提供“立即更新”。
// 边界：读取连接层记录的推迟状态；停止与重启复用环境的关闭/开启开关。
// 不变量：立即更新会中断该主机上的任务，必须先经用户确认。
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import type { EnvironmentId } from "@n9tools/contracts";
import { msg } from "gt-react";
import { Atom } from "effect/reactivity";

import { requestConfirmDialog } from "../confirmDialog";
import { environmentCatalog } from "../connection/catalog";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { waitingSshServerUpdatesAtom } from "../state/sshServerUpdates";
import { toastManager } from "./ui/toast";

/** Switching the environment off stops its server; switching it on starts this app's version. */
export async function updateSshServerNow(
  environmentId: EnvironmentId,
  label: string,
): Promise<void> {
  const confirmed =
    (await requestConfirmDialog(
      m(
        msg`Update N9 on ${{ label }} now? Threads and terminal commands running there will be interrupted.`,
      ),
      { initialFocus: "cancel" },
    )) ?? true;
  if (!confirmed) return;
  for (const enabled of [false, true]) {
    const result = await runAtomCommand(
      appAtomRegistry,
      environmentCatalog.setEnabled,
      { environmentId, enabled },
      { reportFailure: false },
    );
    if (result._tag === "Success") continue;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(msg`Could not update N9 on ${{ label }}`),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Server update failed.")),
      });
    }
    return;
  }
}

const noticesAtom = Atom.make((get) => {
  const waiting = get(waitingSshServerUpdatesAtom);
  return get(environmentSummaries.identitiesAtom).flatMap(({ environmentId, label }) => {
    const update = waiting.get(environmentId);
    return update === undefined ? [] : [{ environmentId, label, work: update.work }];
  });
}).pipe(Atom.withLabel("web-ssh-server-update-notices"));

/** Tells the user once per run of the app, and withdraws the notice once the host is updated. */
export function startSshServerUpdateNotices(): () => void {
  const shown = new Map<EnvironmentId, string>();
  return appAtomRegistry.subscribe(
    noticesAtom,
    (notices) => {
      const waiting = new Set(notices.map(({ environmentId }) => environmentId));
      for (const [environmentId, toastId] of shown) {
        if (waiting.has(environmentId)) continue;
        shown.delete(environmentId);
        toastManager.close(toastId);
      }
      for (const { environmentId, label, work } of notices) {
        if (shown.has(environmentId)) continue;
        const toastId = toastManager.add({
          title: m(msg`N9 update waiting on ${{ label }}`),
          description:
            work === "busy"
              ? m(
                  msg(
                    "Threads or terminal commands are still running there, so the older version keeps running. It updates the next time you connect after they finish.",
                  ),
                )
              : m(
                  msg(
                    "N9 could not check whether work is still running there, so the older version keeps running. If this notice keeps coming back, update it now.",
                  ),
                ),
          timeout: 0,
          actionProps: {
            children: m(msg("Update now")),
            onClick: () => {
              toastManager.close(toastId);
              void updateSshServerNow(environmentId, label);
            },
          },
          data: {
            actionLayout: "stacked-end",
            secondaryActionProps: {
              children: m(msg("Dismiss")),
              onClick: () => toastManager.close(toastId),
            },
            secondaryActionVariant: "ghost",
          },
        });
        shown.set(environmentId, toastId);
      }
    },
    { immediate: true },
  );
}
