import {
  OrchestrationDispatchCommandError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { withI18nMessage } from "./translatable.ts";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2DispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}

export function wasLaunchThreadIdTaken(error: unknown): boolean {
  return isOrchestrationV2ThreadLaunchError(error) && error.threadIdTaken === true;
}

/** The server refused only because a turn is running; the same command can succeed after it. */
export function wasBlockedByActiveTurn(error: unknown): boolean {
  return isOrchestrationV2DispatchCommandError(error) && error.blockedByActiveTurn === true;
}

/** Gives a permission mode refused during a turn its marked text. */
export function localizeRuntimeModeError<E>(error: E): E {
  if (!isOrchestrationV2DispatchCommandError(error) || error.blockedByActiveTurn !== true) {
    return error;
  }
  return withI18nMessage(error, msg("Stop the current turn to change the permission mode."));
}
