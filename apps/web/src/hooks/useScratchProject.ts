import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@n9tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@n9tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/shell";
import type { EnvironmentId } from "@n9tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

function reportScratchFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = Pick<EnvironmentPresentation, "connection" | "serverConfig"> & {
  readonly environmentId: EnvironmentId;
  readonly label: string;
};

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const findEnvironment = (environmentId: EnvironmentId | null) =>
    [...input.environments()].find((entry) => entry.environmentId === environmentId);
  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    const environment = findEnvironment(environmentId);
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  // Work started from an environment stays there, even when it cannot take it right now:
  // `openScratchProject` then names it in an error. The primary is only the default without one.
  const scratchEnvironmentId = (current: EnvironmentId | null): EnvironmentId | null => {
    if (current !== null) return current;
    const primary = input.primaryEnvironmentId();
    if (primary !== null && scratchWorkspaceRootFor(primary) !== null) return primary;
    const offering = [...input.environments()].filter(
      (entry) => scratchWorkspaceRootFor(entry.environmentId) !== null,
    );
    return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
  };

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle = m(msg("Could not start without a project")),
  ): Promise<EnvironmentProject | null> => {
    if (scratchWorkspaceRootFor(environmentId) === null) {
      const environment = findEnvironment(environmentId);
      const connected =
        environment?.connection.phase === "connected" && environment.serverConfig !== null;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description:
            environment === undefined
              ? m(
                  msg(
                    "This app has no connection to that machine. Add it in Settings or choose another machine.",
                  ),
                )
              : connected
                ? m(
                    msg`${{ environment: environment.label }} does not offer threads without a project.`,
                  )
                : m(
                    msg`${{ environment: environment.label }} is not connected. Reconnect it or choose another machine.`,
                  ),
        }),
      );
      return null;
    }
    const command = projectEnvironment.openScratch;
    const result = await runAtomCommand(
      input.registry,
      command,
      { environmentId, input: {} },
      { label: command.label, reportFailure: false, reportDefect: true },
    );
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      reportScratchFailure(failureTitle, squashAtomCommandFailure(result));
    }
    return null;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) =>
          reportScratchFailure(m(msg("Could not start without a project")), error),
        );
    }
  };

  return { scratchWorkspaceRootFor, scratchEnvironmentId, openScratchProject, startScratchThread };
}

export function useScratchProject() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primaryEnvironmentId,
    registry,
    handleNewThread,
  });
}
