import {
  CommandId,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  ProjectId,
  ProjectMutationError,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  localizeProjectDeleteError,
  localizeRuntimeModeError,
  localizeStopAskingError,
  wasBlockedByActiveTurn,
  wasLaunchThreadIdTaken,
} from "./orchestration.ts";
import { errorDisplayMessage } from "./translatable.ts";

const launchError = (fields: { readonly threadIdTaken?: true } = {}) =>
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("command-1"),
    projectId: ProjectId.make("project-1"),
    message: "Failed to launch thread",
    ...fields,
  });

describe("wasLaunchThreadIdTaken", () => {
  it("recognizes a launch refused because its thread id is taken, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const decode = (error: OrchestrationV2ThreadLaunchError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));

    expect(wasLaunchThreadIdTaken(decode(launchError({ threadIdTaken: true })))).toBe(true);
    expect(wasLaunchThreadIdTaken(decode(launchError()))).toBe(false);
    expect(wasLaunchThreadIdTaken(new Error("Failed to launch thread"))).toBe(false);
  });
});

describe("localizeRuntimeModeError", () => {
  it("marks only a mode refused by a running turn, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2DispatchCommandError);
    const refusal = (fields: { readonly blockedByActiveTurn?: true }) =>
      Schema.decodeSync(codec)(
        Schema.encodeSync(codec)(
          new OrchestrationV2DispatchCommandError({
            commandId: CommandId.make("command-1"),
            commandType: "thread.runtime-mode.set",
            message: "From the server",
            ...fields,
          }),
        ),
      );
    const shown = (error: unknown) => errorDisplayMessage(localizeRuntimeModeError(error));

    const blocked = refusal({ blockedByActiveTurn: true });
    expect(wasBlockedByActiveTurn(blocked)).toBe(true);
    expect(shown(blocked)).toBe("Stop the current turn to change the permission mode.");
    expect(wasBlockedByActiveTurn(refusal({}))).toBe(false);
    expect(shown(refusal({}))).toBe("From the server");
  });
});

describe("localizeStopAskingError", () => {
  it("marks only a refused stop-asking approval, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2DispatchCommandError);
    const shown = (fields: { readonly stopAskingRefused?: "not_allowed" | "not_waiting" }) => {
      const error = new OrchestrationV2DispatchCommandError({
        commandId: CommandId.make("command-1"),
        commandType: "runtime-request.respond",
        message: "From the server",
        ...fields,
      });
      return errorDisplayMessage(
        localizeStopAskingError(Schema.decodeSync(codec)(Schema.encodeSync(codec)(error))),
      );
    };

    expect(shown({ stopAskingRefused: "not_allowed" })).toBe(
      "This thread can't switch to Full access, so nothing was approved. Approve just this request instead.",
    );
    expect(shown({ stopAskingRefused: "not_waiting" })).toBe(
      "This request no longer needs an answer, so nothing was changed.",
    );
    expect(shown({})).toBe("From the server");
  });
});

describe("localizeProjectDeleteError", () => {
  it("marks only a removal refused over unconfirmed threads, after a wire round trip", () => {
    const codec = Schema.toCodecJson(ProjectMutationError);
    const shown = (fields: { readonly hasUnconfirmedThreads?: true }) => {
      const error = new ProjectMutationError({
        commandId: CommandId.make("command-1"),
        message: "From the server",
        ...fields,
      });
      return errorDisplayMessage(
        localizeProjectDeleteError(Schema.decodeSync(codec)(Schema.encodeSync(codec)(error))),
      );
    };

    expect(shown({ hasUnconfirmedThreads: true })).toBe(
      "The project has new threads since removal was confirmed. Review them and try again.",
    );
    expect(shown({})).toBe("From the server");
  });
});
