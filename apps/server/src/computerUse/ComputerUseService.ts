// 职责：computer use 的唯一服务入口；按宿主平台选择 provider，并串行化会改变桌面的动作。
// 边界：RPC 与 MCP 工具只依赖本服务；授权（设置开关、存活线程、非链接环境；不限线程权限模式）由 MCP 层在每次调用时检查。
// 不变量：桌面是全机共享资源，同一时刻只执行一个动作；没有可用 provider 时一律 fail-closed，
//         但每次调用都会重新查找；provider 只会收到通过 actionContracts 校验的参数。
import { ComputerUseError, type ComputerUseStatus } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import { contradictedAction, withVerification } from "./actionContracts/actionResult.ts";
import {
  validateActionParams,
  validateApp,
  validateObserveParams,
} from "./actionContracts/actionValidation.ts";
import { TreeBaselines } from "./actionContracts/snapshotTreeDiff.ts";
import * as DesktopScriptProvider from "./desktopScript/DesktopScriptProvider.ts";
import * as MacosProvider from "./macos/MacosProvider.ts";
import type {
  BeforeSend,
  ComputerActionMethod,
  ComputerActionParams,
  ComputerObserveParams,
  ComputerProvider,
} from "./protocol.ts";

export type ComputerUseOperations = Omit<ComputerProvider, "platform" | "permissions">;

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  ComputerUseOperations & {
    readonly status: Effect.Effect<ComputerUseStatus>;
    /** Whether this machine has a provider at all. Starts no helper and reads no permission. */
    readonly available: Effect.Effect<boolean>;
  }
>()("n9/computerUse/ComputerUseService") {}

/** `undefined` with a reason means this machine has no working provider. */
export type ComputerProviderSelection =
  | { readonly provider: ComputerProvider }
  | { readonly provider?: undefined; readonly reason: string };

const failWhen = (problem: ComputerUseError | null) =>
  problem === null ? Effect.void : Effect.fail(problem);

const unavailable = (reason: string) =>
  Effect.fail(new ComputerUseError({ code: "unsupported_capability", reason }));

const serve = Effect.fn("ComputerUseService.serve")(function* (
  findProvider: Effect.Effect<ComputerProvider, ComputerUseError>,
) {
  const desktop = yield* Semaphore.make(1);
  const baselines = new TreeBaselines();

  const act = Effect.fnUntraced(function* (
    provider: ComputerProvider,
    method: ComputerActionMethod,
    params: ComputerActionParams,
    beforeSend: BeforeSend | undefined,
  ) {
    if (method === "typeText" && params.elementIndex !== undefined) {
      const { supports } = yield* provider.capabilities;
      // A provider without element typing ignores the element and types wherever the focus is.
      if (supports.actions.typeTextElement !== true) {
        return yield* new ComputerUseError({
          code: "unsupported_capability",
          reason:
            "This machine cannot type into a specific element. Click the field, then type without an element index.",
        });
      }
    }
    const result = withVerification(yield* provider.action(method, params, beforeSend));
    yield* failWhen(contradictedAction(result));
    return baselines.apply(params, result, yield* Clock.currentTimeMillis);
  }, desktop.withPermits(1));

  return ComputerUseService.of({
    available: Effect.isSuccess(findProvider),
    status: findProvider.pipe(
      Effect.flatMap(({ platform, permissions }) =>
        Effect.map(permissions, (read): ComputerUseStatus => ({
          state: "available",
          platform,
          ...read,
        })),
      ),
      Effect.catch((error) =>
        Effect.succeed<ComputerUseStatus>({ state: "unavailable", reason: error.message }),
      ),
    ),
    capabilities: findProvider.pipe(
      Effect.flatMap((provider) => provider.capabilities),
      Effect.map((capabilities) => ({
        ...capabilities,
        supports: {
          ...capabilities.supports,
          observation: { ...capabilities.supports.observation, treeDiff: true },
        },
      })),
    ),
    openPermissions: Effect.fn("ComputerUseService.openPermissions")(function* (id, options) {
      return yield* (yield* findProvider).openPermissions(id, options);
    }),
    resetPermissions: Effect.flatMap(findProvider, (provider) => provider.resetPermissions),
    listApps: Effect.flatMap(findProvider, (provider) => provider.listApps),
    launchApp: Effect.fn("ComputerUseService.launchApp")(function* (params, beforeSend) {
      yield* failWhen(validateApp(params.app));
      const provider = yield* findProvider;
      return yield* desktop.withPermits(1)(provider.launchApp(params, beforeSend));
    }),
    listWindows: Effect.fn("ComputerUseService.listWindows")(function* (params) {
      yield* failWhen(validateApp(params.app));
      return yield* (yield* findProvider).listWindows(params);
    }),
    snapshot: Effect.fn("ComputerUseService.snapshot")(function* (
      params: ComputerObserveParams,
      beforeSend?: BeforeSend,
    ) {
      yield* failWhen(validateObserveParams(params));
      const read = (yield* findProvider).snapshot(params, beforeSend);
      // Bringing a window forward changes the desktop, so it waits its turn like an action.
      const result = yield* params.restoreWindow === true ? desktop.withPermits(1)(read) : read;
      return baselines.apply(params, result, yield* Clock.currentTimeMillis);
    }),
    action: Effect.fn("ComputerUseService.action")(function* (method, params, beforeSend) {
      yield* Effect.annotateCurrentSpan({ "computer_use.method": method });
      const provider = yield* findProvider;
      yield* failWhen(validateActionParams(method, params, provider.platform));
      return yield* act(provider, method, params, beforeSend);
    }),
  });
});

export const make = (selection: ComputerProviderSelection) =>
  serve(
    selection.provider === undefined
      ? unavailable(selection.reason)
      : Effect.succeed(selection.provider),
  );

const selectProvider = Effect.gen(function* () {
  switch (yield* HostProcess.Platform) {
    case "darwin":
      return yield* MacosProvider.make();
    case "linux":
    case "win32":
      return yield* DesktopScriptProvider.make;
    default:
      return yield* unavailable("Computer use is not supported on this operating system.");
  }
});

/** @public For tests that supply their own provider. */
export const layerWith = (selection: ComputerProviderSelection) =>
  Layer.effect(ComputerUseService, make(selection));

/** Selecting a provider only looks for its files and, on Linux, a desktop session. The provider starts its helper on first use. */
export const layer = Layer.effect(
  ComputerUseService,
  Effect.gen(function* () {
    const services = yield* Effect.context<Effect.Services<typeof selectProvider>>();
    const lookup = yield* Semaphore.make(1);
    let found: ComputerProvider | undefined;
    const find = Effect.suspend(() =>
      found === undefined ? selectProvider : Effect.succeed(found),
    ).pipe(
      Effect.tap((provider) =>
        Effect.sync(() => {
          found = provider;
        }),
      ),
      Effect.provideContext(services),
      lookup.withPermits(1),
    );
    return yield* serve(Effect.suspend(() => (found === undefined ? find : Effect.succeed(found))));
  }),
).pipe(Layer.provide(ProcessRunner.layer));
