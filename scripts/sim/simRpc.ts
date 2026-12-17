// RPC access to a lane's server: tokens come from the server's own CLI through the scenario
// helpers, and each token gets its own socket so a lane can also act as a reduced-scope client.
import type { AuthGrantScope } from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import { makeState, rpcClientForToken } from "../scenarios/n9.ts";

export const issueToken = Effect.fn("sim.issueToken")(function* (
  home: string,
  scopes: ReadonlyArray<AuthGrantScope> = [],
) {
  const issued = yield* makeState(home).cli([
    "auth",
    "session",
    "issue",
    "--token-only",
    "--label",
    scopes.length === 0 ? "sim" : "sim-scoped",
    ...scopes.flatMap((scope) => ["--scope", scope]),
  ]);
  return issued.stdout.trim();
});

/** The typed client for `origin`, built into the caller's scope; closing it closes the socket. */
export const connectRpc = rpcClientForToken;

export type WsClient = Effect.Success<ReturnType<typeof connectRpc>>;

/** `Tag` or `Tag:code` for an RPC failure, such as `RoomError:invalid_request`. */
export const describeFailure = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return String(error);
  const tag: unknown = Reflect.get(error, "_tag");
  const code: unknown = Reflect.get(error, "code") ?? Reflect.get(error, "reason");
  return `${typeof tag === "string" ? tag : "Error"}${typeof code === "string" ? `:${code}` : ""}`;
};
