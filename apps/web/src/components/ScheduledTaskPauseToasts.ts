import type { EnvironmentId } from "@n9tools/contracts";
import { autoPauseKey, autoPauseText } from "@n9tools/client-runtime/scheduled-task-auto-pause";
import type { AnyRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, onCurrentMessagesChange } from "gt-react";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

const SEEN_KEY = "n9code:scheduled-task-pauses:v1";
const SeenPauses = Schema.Array(Schema.String);
const MAX_SEEN = 200;

/** Every loaded task that is paused for failing, and the machines whose list is loaded. */
const pausesAtom = Atom.make((get) => {
  const loaded = new Set<EnvironmentId>();
  const pauses = [...get(environmentServerConfigsAtom).keys()].flatMap((environmentId) => {
    const list = AsyncResult.getOrElse(
      get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} })),
      () => null,
    );
    if (list === null) return [];
    loaded.add(environmentId);
    return list.tasks.flatMap((task) =>
      task.autoPause === undefined
        ? []
        : [
            {
              key: autoPauseKey(environmentId, task, task.autoPause),
              environmentId,
              title: task.title,
              pause: task.autoPause,
            },
          ],
    );
  });
  return { loaded, pauses };
}).pipe(Atom.withLabel("web-scheduled-task-pauses"));

const readSeen = (): ReadonlyArray<string> => {
  try {
    return getLocalStorageItem(SEEN_KEY, SeenPauses) ?? [];
  } catch {
    return [];
  }
};

type Pause = Atom.Type<typeof pausesAtom>["pauses"][number];

/** Tells once per pause, also after a reload, that a task stopped because its runs keep failing. */
export function startScheduledTaskPauseToasts(router: AnyRouter): () => void {
  const shown = new Map<string, { readonly id: string; readonly pause: Pause }>();
  const toastOf = (toast: Pause) =>
    stackedThreadToast({
      type: "warning",
      title: m(msg`Scheduled task paused: ${{ title: toast.title }}`),
      description: autoPauseText(toast.pause, m),
      timeout: 0,
      actionProps: {
        children: m(msg("Open scheduled tasks")),
        onClick: () => {
          const id = shown.get(toast.key)?.id;
          if (id !== undefined) toastManager.close(id);
          void router.navigate({
            to: "/settings/scheduled-tasks",
            search: { environmentId: toast.environmentId },
          });
        },
      },
    });
  const stopShowing = appAtomRegistry.subscribe(
    pausesAtom,
    ({ loaded, pauses }) => {
      const current = new Set(pauses.map(({ key }) => key));
      for (const [key, { id, pause }] of shown) {
        if (current.has(key) || !loaded.has(pause.environmentId)) continue;
        shown.delete(key);
        toastManager.close(id);
      }
      const seen = readSeen();
      const fresh = pauses.filter(({ key }) => !shown.has(key) && !seen.includes(key));
      if (fresh.length === 0) return;
      try {
        setLocalStorageItem(
          SEEN_KEY,
          [...seen, ...fresh.map(({ key }) => key)].slice(-MAX_SEEN),
          SeenPauses,
        );
      } catch {}
      for (const pause of fresh) {
        shown.set(pause.key, { id: toastManager.add(toastOf(pause)), pause });
      }
    },
    { immediate: true },
  );
  // The first notices can come before the language is loaded.
  const stopTranslating = onCurrentMessagesChange(() => {
    for (const { id, pause } of shown.values()) toastManager.update(id, toastOf(pause));
  });
  return () => {
    stopShowing();
    stopTranslating();
  };
}
