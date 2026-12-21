// 职责：用 macOS 助手实现 ComputerProvider；首次使用时才启动助手，断开、卡死或闲置后换新一代。
// 边界：输入已由 ComputerUseService 校验；传输细节在 HelperSession.ts，权限在 MacosPermissions.ts。
// 不变量：同一时刻最多一代可用助手，且每一代都归 provider 的 Scope 所有，服务器退出时必须一并终止；
//         助手启动时看到的授权可能一直不变，所以新授权出现后必须换新进程，但不得打断进行中的请求；
//         改变桌面的请求要等助手答完之前的全部请求才写入，写入前可撤销，写入后一定做完。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError, type ComputerUsePermissionId } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type {
  BeforeSend,
  ComputerActionMethod,
  ComputerActionResult,
  ComputerLaunchAppResult,
  ComputerListAppsResult,
  ComputerListWindowsResult,
  ComputerProvider,
  ComputerProviderCapabilities,
  ComputerSnapshotResult,
} from "../protocol.ts";
import { finishOnceSent } from "../finishOnceSent.ts";
import * as HelperSession from "./HelperSession.ts";
import * as MacosHelper from "./MacosHelper.ts";
import * as MacosPermissions from "./MacosPermissions.ts";

interface HelperResults extends Record<ComputerActionMethod, ComputerActionResult> {
  readonly listApps: ComputerListAppsResult;
  readonly launchApp: ComputerLaunchAppResult;
  readonly listWindows: ComputerListWindowsResult;
  readonly getAppState: ComputerSnapshotResult;
}

const IDLE_SHUTDOWN = "2 minutes";
const MAX_PARALLEL_READS = 64;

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
  const providerScope = yield* Effect.scope;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const resolveHelper = MacosHelper.resolve().pipe(Effect.provideContext(services));
  yield* resolveHelper;

  const startup = yield* Semaphore.make(1);
  /** A read takes one permit, a change to the desktop all: the helper cannot take back a queued one. */
  const turns = yield* Semaphore.make(MAX_PARALLEL_READS);
  const idle = yield* FiberHandle.make<void>();
  let current:
    | { readonly session: HelperSession.HelperSession; readonly scope: Scope.Closeable }
    | undefined;
  let inFlight = 0;
  /** What the helper may have been refused; macOS can keep that answer for the process's life. */
  let refused: ReadonlySet<ComputerUsePermissionId> = new Set();
  let outdated = false;
  /** Whether a helper has accepted this server; the helper refuses one N9 did not start. */
  let accepted = false;

  const start = Effect.fn("computerUse.macos.startHelper")(function* () {
    const helper = yield* resolveHelper;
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
      current = { session, scope: sessionScope };
      outdated = false;
      accepted = true;
      return session;
    }).pipe(Effect.onError((cause) => Scope.close(sessionScope, Exit.failCause(cause))));
  });

  // Callers that arrive while the helper starts wait here, then share the session it produced.
  const session = startup.withPermits(1)(
    Effect.suspend(() =>
      current !== undefined && !Deferred.isDoneUnsafe(current.session.closed)
        ? Effect.succeed(current.session)
        : start(),
    ),
  );

  const stopUnusedHelper = startup.withPermits(1)(
    Effect.suspend(() => {
      if (inFlight > 0 || current === undefined) return Effect.void;
      const { scope } = current;
      current = undefined;
      return Scope.close(scope, Exit.void);
    }).pipe(Effect.uninterruptible),
  );
  const stopWhenUnused = Effect.suspend(() =>
    inFlight > 0
      ? Effect.void
      : FiberHandle.run(
          idle,
          outdated
            ? stopUnusedHelper
            : Effect.andThen(Effect.sleep(IDLE_SHUTDOWN), stopUnusedHelper),
        ),
  );
  const replaceHelper = Effect.suspend(() => {
    outdated = current !== undefined;
    return outdated ? stopWhenUnused : Effect.void;
  });

  const withSession = <A>(
    use: (session: HelperSession.HelperSession) => Effect.Effect<A, ComputerUseError>,
  ) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        inFlight += 1;
        return FiberHandle.clear(idle);
      }),
      () => Effect.flatMap(session, use),
      () =>
        Effect.suspend(() => {
          inFlight -= 1;
          return stopWhenUnused;
        }),
    );

  const { permissions, openPermissions, resetPermissions } = yield* MacosPermissions.make({
    helper: resolveHelper,
    onStatus: ({ permissions }) =>
      Effect.suspend(() => {
        const newlyGranted = permissions.some(({ id, granted }) => granted && refused.has(id));
        refused = new Set(permissions.flatMap(({ id, granted }) => (granted ? [] : [id])));
        return newlyGranted ? replaceHelper : Effect.void;
      }),
  });

  const call = Effect.fn("computerUse.macos.call")(function* <
    Method extends HelperSession.HelperMethod,
  >(
    method: Method,
    params: object,
    {
      requirement,
      beforeSend = Effect.void,
    }: {
      readonly requirement?: {
        readonly name: string;
        readonly isMet: (supports: Supports) => boolean | undefined;
      };
      readonly beforeSend?: BeforeSend | undefined;
    } = {},
  ) {
    const isRead =
      method === "listApps" ||
      method === "listWindows" ||
      (method === "getAppState" && !("restoreWindow" in params && params.restoreWindow === true));
    const send = (onSent: () => void) =>
      withSession(({ capabilities, request }) =>
        Effect.gen(function* () {
          if (requirement !== undefined) {
            yield* requireCapability(requirement.isMet(capabilities.supports), requirement.name);
          }
          yield* beforeSend;
          // The helper ships with this server and passed the protocol handshake, so its results are trusted.
          return (yield* request(method, params, onSent)) as HelperResults[Method];
        }),
      ).pipe(turns.withPermits(isRead ? 1 : MAX_PARALLEL_READS));
    return yield* finishOnceSent(providerScope, send);
  });

  // A failed capture may be a refused one, so the next status that shows the grant replaces the helper.
  const noteScreenshot = (result: ComputerSnapshotResult) =>
    Effect.sync(() => {
      if (result.screenshotStatus.state === "failed")
        refused = new Set([...refused, "screenshots"]);
    });

  const provider: ComputerProvider = {
    platform: "darwin",
    capabilities: withSession(({ capabilities }) => Effect.succeed(capabilities)),
    // Grants alone would read as ready even where the helper refuses this server.
    permissions: Effect.tap(permissions, () =>
      accepted
        ? Effect.void
        : withSession(() => Effect.void).pipe(
            Effect.catchTags({
              ComputerUseError: (error) =>
                error.code === "provider_incompatible" ? Effect.fail(error) : Effect.void,
            }),
          ),
    ),
    openPermissions,
    resetPermissions: Effect.ensuring(resetPermissions, replaceHelper),
    listApps: call("listApps", {}),
    launchApp: (params, beforeSend) =>
      call("launchApp", params, {
        requirement: { name: "starting apps", isMet: (supports) => supports.apps.launch },
        beforeSend,
      }),
    listWindows: (params) =>
      call("listWindows", params, {
        requirement: { name: "listing windows", isMet: (supports) => supports.windows.list },
      }),
    snapshot: (params, beforeSend) =>
      call("getAppState", params, { beforeSend }).pipe(Effect.tap(noteScreenshot)),
    action: (method, params, beforeSend) =>
      call(method, params, {
        requirement: {
          name: method,
          isMet: ({ actions }) =>
            actions[method === "performSecondaryAction" ? "performAction" : method],
        },
        beforeSend,
      }).pipe(Effect.tap(noteScreenshot)),
  };
  return provider;
});
