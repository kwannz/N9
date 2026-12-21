// 职责：用 macOS 助手实现 ComputerProvider；首次使用时才启动助手，断开或卡死后换新一代。
// 边界：输入已由 ComputerUseService 校验；传输细节在 HelperSession.ts，权限在 MacosPermissions.ts。
// 不变量：同一时刻最多一代可用助手，且每一代都归 provider 的 Scope 所有，服务器退出时必须一并终止。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type {
  ComputerActionMethod,
  ComputerActionResult,
  ComputerLaunchAppResult,
  ComputerListAppsResult,
  ComputerListWindowsResult,
  ComputerProvider,
  ComputerProviderCapabilities,
  ComputerSnapshotResult,
} from "../protocol.ts";
import * as HelperSession from "./HelperSession.ts";
import * as MacosHelper from "./MacosHelper.ts";
import * as MacosPermissions from "./MacosPermissions.ts";

interface HelperResults extends Record<ComputerActionMethod, ComputerActionResult> {
  readonly listApps: ComputerListAppsResult;
  readonly launchApp: ComputerLaunchAppResult;
  readonly listWindows: ComputerListWindowsResult;
  readonly getAppState: ComputerSnapshotResult;
}

type Supports = ComputerProviderCapabilities["supports"];

const requireCapability = (supported: boolean | undefined, name: string) =>
  supported === true
    ? Effect.void
    : Effect.fail(
        new ComputerUseError({
          code: "unsupported_capability",
          reason: `This N9 Computer Use version does not support ${name}. Update the N9 desktop app.`,
        }),
      );

export const make = Effect.fn("computerUse.macos.make")(function* (
  host: HelperSession.HelperHost = HelperSession.defaultHost,
) {
  const helper = yield* MacosHelper.resolve();
  const { permissions, openPermissions, resetPermissions } = yield* MacosPermissions.make(helper);
  const providerScope = yield* Effect.scope;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ChildProcessSpawner.ChildProcessSpawner
  >();

  const startup = yield* Semaphore.make(1);
  let current: HelperSession.HelperSession | undefined;

  const start = Effect.fn("computerUse.macos.startHelper")(function* () {
    const sessionScope = yield* Scope.fork(providerScope);
    return yield* Effect.gen(function* () {
      const session = yield* HelperSession.open(helper, host).pipe(
        Scope.provide(sessionScope),
        Effect.provideContext(services),
      );
      // Stops the process of a session that ended for any reason, including one that is wedged.
      yield* Deferred.await(session.closed).pipe(
        Effect.exit,
        Effect.andThen(Effect.uninterruptible(Scope.close(sessionScope, Exit.void))),
        Effect.forkIn(providerScope),
      );
      current = session;
      return session;
    }).pipe(Effect.onError((cause) => Scope.close(sessionScope, Exit.failCause(cause))));
  });

  // Callers that arrive while the helper starts wait here, then share the session it produced.
  const session = startup.withPermits(1)(
    Effect.suspend(() =>
      current !== undefined && !Deferred.isDoneUnsafe(current.closed)
        ? Effect.succeed(current)
        : start(),
    ),
  );

  const call = Effect.fn("computerUse.macos.call")(function* <
    Method extends HelperSession.HelperMethod,
  >(
    method: Method,
    params: object,
    requirement?: {
      readonly name: string;
      readonly isMet: (supports: Supports) => boolean | undefined;
    },
  ) {
    const { capabilities, request } = yield* session;
    if (requirement !== undefined) {
      yield* requireCapability(requirement.isMet(capabilities.supports), requirement.name);
    }
    // The helper ships with this server and passed the protocol handshake, so its results are trusted.
    return (yield* request(method, params)) as HelperResults[Method];
  });

  const provider: ComputerProvider = {
    platform: "darwin",
    capabilities: Effect.map(session, ({ capabilities }) => capabilities),
    permissions,
    openPermissions,
    resetPermissions,
    listApps: call("listApps", {}),
    launchApp: (params) =>
      call("launchApp", params, {
        name: "starting apps",
        isMet: (supports) => supports.apps.launch,
      }),
    listWindows: (params) =>
      call("listWindows", params, {
        name: "listing windows",
        isMet: (supports) => supports.windows.list,
      }),
    snapshot: (params) => call("getAppState", params),
    action: (method, params) =>
      call(method, params, {
        name: method,
        isMet: ({ actions }) =>
          actions[method === "performSecondaryAction" ? "performAction" : method],
      }),
  };
  return provider;
});
