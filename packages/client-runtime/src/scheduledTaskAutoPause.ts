import type { EnvironmentId, ScheduledTask, ScheduledTaskAutoPause } from "@n9tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** Why the server paused a task on its own, with the error of its last failed run. */
export function autoPauseText(pause: ScheduledTaskAutoPause, resolve: M = mFallback): string {
  const { error, failures } = pause;
  return pause.accountProblem
    ? resolve(
        msg`Paused: the agent is signed out or out of credit. Fix that, then resume. Last error: ${{ error }}`,
      )
    : resolve(msg`Paused after ${{ failures }} failed runs in a row. Last error: ${{ error }}`);
}

/** The last run's error, unless the pause already shows it. */
export function runErrorBesidePause(
  task: Pick<ScheduledTask, "lastRunError" | "autoPause">,
): string | null {
  return task.lastRunError === task.autoPause?.error ? null : task.lastRunError;
}

/** Names one pause: a task that is resumed and paused again gets a new one. */
export const autoPauseKey = (
  environmentId: EnvironmentId,
  task: Pick<ScheduledTask, "id">,
  pause: ScheduledTaskAutoPause,
): string => `${environmentId}:${task.id}:${pause.at}`;
