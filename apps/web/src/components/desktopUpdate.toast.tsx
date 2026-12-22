import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import type { DesktopBridge, DesktopUpdateState } from "@n9tools/contracts";
import { msg, T } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import {
  getDesktopUpdateCheckError,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
} from "./desktopUpdate.logic";
import { m } from "../i18n/messages";
import { stackedThreadToast, toastManager } from "./ui/toast";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

export async function openDesktopUpdateReleaseNotes(
  shell: DesktopUpdateShell | undefined,
  releaseUrl: string,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(releaseUrl))) return;
  } catch {}
  toastManager.add({ type: "error", title: m(msg("Unable to open release notes")) });
}

/** Runs a check the user asked for. Only these report a failure; background checks stay quiet. */
export async function checkForDesktopUpdate(
  bridge: Pick<DesktopBridge, "checkForUpdate" | "openExternal">,
  managedDenial: string | undefined,
): Promise<void> {
  const failure = await bridge.checkForUpdate().then(
    (result) => getDesktopUpdateCheckError(result, managedDenial, m),
    (error: unknown) => thrownErrorMessage(error, m) ?? m(msg("Update check failed.")),
  );
  if (failure === null) return;
  const id = toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Could not check for updates")),
      description: failure,
      ...(managedDenial === undefined
        ? {
            actionProps: {
              children: m(msg("Open download page")),
              onClick: () => {
                toastManager.close(id);
                void openDesktopUpdateReleaseNotes(bridge, getDesktopUpdateReleaseHistoryUrl());
              },
            },
          }
        : {}),
    }),
  );
}

function ReleaseNotesLink({
  shell,
  releaseUrl,
}: {
  shell: DesktopUpdateShell;
  releaseUrl: string;
}) {
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
      type="button"
    >
      <T>Read more</T>
      <ArrowRightIcon
        aria-hidden
        className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
        strokeWidth={2.25}
      />
    </button>
  );
}

export function showDesktopUpdateDownloadedToast(
  shell: DesktopUpdateShell,
  state: DesktopUpdateState,
): void {
  const releaseUrl = getDesktopUpdateReleaseUrl(getDesktopUpdateDownloadedVersion(state));
  toastManager.add({
    type: "success",
    title: m(msg("Update downloaded")),
    description: (
      <>
        <T>Restart the app from the update button to install it.</T>
        {releaseUrl ? <ReleaseNotesLink releaseUrl={releaseUrl} shell={shell} /> : null}
      </>
    ),
  });
}
