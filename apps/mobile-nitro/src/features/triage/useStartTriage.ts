import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import type { AuthClientPresentationMetadata, EnvironmentId } from "@n9tools/contracts";
import { CLI_INSTALL_GUIDE_URL } from "@n9tools/shared/cliRelease";
import { TRIAGE_CLI_COMMAND } from "@n9tools/shared/triagePrompt";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m as mNow } from "../../i18n/messages.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { n9Platform, openUrl } from "../../platform/native.ts";
import { setComposerDraftText } from "../../state/composerDrafts.ts";
import { beginNewChat, newChatDraftAtom, selectNewChatProject } from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { copyText, showAlert } from "../../ui/uikit.ts";

function nitroClientMetadata(): AuthClientPresentationMetadata {
  const build = n9Platform().getAppBuild();
  const osMajorVersion = Number.parseInt(build.systemVersion.split(".")[0] ?? "", 10);
  const deviceModel = build.deviceName.trim();
  return {
    // oxlint-disable-next-line n9code/no-untranslated-copy -- product name
    label: "N9 Mobile",
    deviceType: "mobile",
    ...(Platform.OS === "ios"
      ? { os: "iOS" as const }
      : Platform.OS === "android"
        ? { os: "Android" as const }
        : {}),
    ...(Number.isFinite(osMajorVersion) && osMajorVersion > 0 ? { osMajorVersion } : {}),
    ...(deviceModel ? { deviceModel } : {}),
    surface: "mobile",
    ...(build.version ? { appVersion: build.version } : {}),
  };
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? (errorDisplayMessage(error, mNow) ?? error.message) : fallback;
}

function showTriageFailure(message: string): void {
  void showAlert(
    mNow(msg("Could not start triage")),
    mNow(
      msg`${{ message }} Run ${{ command: TRIAGE_CLI_COMMAND }} in a terminal on that machine instead.`,
    ),
    [
      { title: mNow(msg("Copy command")), style: "default" },
      { title: mNow(msg`How to install ${{ command: "n9" }}`), style: "default" },
      { title: mNow(msg("OK")), style: "cancel" },
    ],
  ).then((index) => {
    if (index === 0) copyText(TRIAGE_CLI_COMMAND);
    if (index === 1) openUrl(CLI_INSTALL_GUIDE_URL);
  });
}

/**
 * In-app `n9 triage`, matching apps/mobile's `useStartTriage`:
 * asks the server to prepare the triage session files and source checkout, opens the scratch
 * project, pre-fills a NewChat draft with the triage playbook prompt, and opens NewChat.
 */
export async function startTriage(environmentId: EnvironmentId): Promise<void> {
  const scratch = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (scratch._tag === "Failure") {
    if (!isAtomCommandInterrupted(scratch)) {
      showTriageFailure(
        errorText(
          squashAtomCommandFailure(scratch),
          mNow(msg("This machine cannot start threads without a project.")),
        ),
      );
    }
    return;
  }

  const prepared = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.prepareTriage,
    { environmentId, input: { client: nitroClientMetadata() } },
    { reportFailure: false },
  );
  if (prepared._tag === "Failure") {
    if (!isAtomCommandInterrupted(prepared)) {
      showTriageFailure(
        errorText(
          squashAtomCommandFailure(prepared),
          mNow(msg("The server could not prepare it.")),
        ),
      );
    }
    return;
  }

  beginNewChat();
  selectNewChatProject(environmentId, scratch.value.id);
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft !== null) {
    setComposerDraftText(`${environmentId}:${draft.threadId}`, prepared.value.prompt);
  }
  openNewChatWithDraft();
}

export function useStartTriage() {
  return startTriage;
}
