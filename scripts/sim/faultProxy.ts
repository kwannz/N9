// A loopback proxy in front of the Berserk gateway that fails model calls on cue, so a lane can
// see how rooms behave when the provider rejects, throttles, stalls or drops a turn.
// oxlint-disable effecttsgo/node-builtin-import -- a raw proxy must pipe sockets and hold or destroy them mid-request
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class FaultProxyError extends Schema.TaggedError<FaultProxyError>()("FaultProxyError", {
  message: Schema.String,
}) {}

export const FaultKind = Schema.Literals(["none", "401", "402", "429", "503", "timeout", "reset"]);
export type FaultKind = typeof FaultKind.Type;

export interface FaultPlan {
  readonly kind: FaultKind;
  /** How many model calls fail before the proxy forwards again; absent fails every call. */
  readonly times?: number;
  readonly retryAfterSeconds?: number;
  /** How long a `timeout` fault holds the call before dropping it. */
  readonly hangMs?: number;
}

export type FaultAction =
  | { readonly _tag: "forward" }
  | {
      readonly _tag: "respond";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    }
  | { readonly _tag: "hang"; readonly ms: number }
  | { readonly _tag: "reset" };

const MODEL_CALL = /\/(?:chat\/completions|responses|messages)(?:\?|$)/u;

/** Only turns are faulted: model discovery at sign-in and balance reads always pass. */
export const isModelCall = (method: string, path: string) =>
  method.toUpperCase() === "POST" && MODEL_CALL.test(path);

const STATUS_ERRORS: Readonly<Record<"401" | "402" | "429" | "503", string>> = {
  "401": "invalid_api_key",
  "402": "insufficient_quota",
  "429": "rate_limit_exceeded",
  "503": "service_unavailable",
};

export function decideFault(
  plan: FaultPlan,
  injectedSoFar: number,
  request: { readonly method: string; readonly path: string },
): FaultAction {
  if (plan.kind === "none" || !isModelCall(request.method, request.path)) {
    return { _tag: "forward" };
  }
  if (plan.times !== undefined && injectedSoFar >= plan.times) return { _tag: "forward" };
  if (plan.kind === "timeout") return { _tag: "hang", ms: plan.hangMs ?? 150_000 };
  if (plan.kind === "reset") return { _tag: "reset" };
  const code = STATUS_ERRORS[plan.kind];
  return {
    _tag: "respond",
    status: Number(plan.kind),
    headers: {
      "content-type": "application/json",
      ...(plan.kind === "429" ? { "retry-after": String(plan.retryAfterSeconds ?? 2) } : {}),
    },
    body: JSON.stringify({ error: { message: `sim fault ${plan.kind}`, type: code, code } }),
  };
}

export interface FaultProxyStats {
  readonly requests: number;
  readonly modelCalls: number;
  readonly injected: number;
}

export interface FaultProxy {
  /** Pass as the gateway origin: `http://127.0.0.1:<port>`, no path. */
  readonly origin: string;
  readonly arm: (plan: FaultPlan) => Effect.Effect<void>;
  readonly stats: Effect.Effect<FaultProxyStats>;
}

const HOP_BY_HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade"]);

/** Starts the proxy in the caller's scope; closing the scope stops it and drops held calls. */
export const makeFaultProxy = Effect.fn("faultProxy.make")(function* (upstream: string) {
  const target = new URL(upstream);
  let plan: FaultPlan = { kind: "none" };
  let injected = 0;
  let injectedTotal = 0;
  let requests = 0;
  let modelCalls = 0;
  const sockets = new Set<NodeNet.Socket>();

  const forward = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const headers: NodeHttp.OutgoingHttpHeaders = { host: target.host };
    for (const [name, value] of Object.entries(request.headers)) {
      if (!HOP_BY_HOP.has(name) && value !== undefined) headers[name] = value;
    }
    const outbound = NodeHttps.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: request.method,
        path: request.url,
        headers,
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    outbound.on("error", () => request.socket.destroy());
    request.pipe(outbound);
  };

  const server = NodeHttp.createServer((request, response) => {
    requests += 1;
    const call = { method: request.method ?? "GET", path: request.url ?? "/" };
    if (isModelCall(call.method, call.path)) modelCalls += 1;
    const action = decideFault(plan, injected, call);
    if (action._tag !== "forward") {
      injected += 1;
      injectedTotal += 1;
    }
    switch (action._tag) {
      case "forward":
        return forward(request, response);
      case "respond":
        request.resume();
        response.writeHead(action.status, action.headers);
        return response.end(action.body);
      case "hang": {
        request.resume();
        // oxlint-disable-next-line effecttsgo/global-timers -- runs in a node request handler, outside any fiber
        const timer = setTimeout(() => request.socket.destroy(), action.ms);
        request.socket.once("close", () => clearTimeout(timer));
        return;
      }
      case "reset":
        return request.socket.destroy();
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  const port = yield* Effect.acquireRelease(
    Effect.callback<number, FaultProxyError>((resume) => {
      server.once("error", (error) =>
        resume(Effect.fail(new FaultProxyError({ message: error.message }))),
      );
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(
          typeof address === "object" && address !== null
            ? Effect.succeed(address.port)
            : Effect.fail(new FaultProxyError({ message: "The fault proxy has no port." })),
        );
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resume(Effect.void));
      }),
  );

  return {
    origin: `http://127.0.0.1:${port}`,
    arm: (next) =>
      Effect.sync(() => {
        plan = next;
        injected = 0;
      }),
    stats: Effect.sync(() => ({ requests, modelCalls, injected: injectedTotal })),
  } satisfies FaultProxy;
});
