// 职责：computer use 的唯一服务入口；按宿主平台选择 provider，并串行化会改变桌面的动作。
// 边界：RPC 与 MCP 工具只依赖本服务；授权（设置开关、full-access）由 MCP 层在每次调用时检查。
// 不变量：桌面是全机共享资源，同一时刻只执行一个动作；没有可用 provider 时一律 fail-closed；
//         provider 只会收到通过 actionContracts 校验的参数。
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
import * as MacosProvider from "./macos/MacosProvider.ts";
import type {
  ComputerActionMethod,
  ComputerActionParams,
  ComputerObserveParams,
  ComputerProvider,
} from "./protocol.ts";

export type ComputerUseOperations = Omit<ComputerProvider, "platform" | "permissions">;

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  ComputerUseOperations & { readonly status: Effect.Effect<ComputerUseStatus> }
>()("n9/computerUse/ComputerUseService") {}

/** `undefined` with a reason means this machine has no working provider. */
export type ComputerProviderSelection =
  | { readonly provider: ComputerProvider }
  | { readonly provider?: undefined; readonly reason: string };

const failWhen = (problem: ComputerUseError | null) =>
  problem === null ? Effect.void : Effect.fail(problem);

export const make = Effect.fn("ComputerUseService.make")(function* (
  selection: ComputerProviderSelection,
) {
  const { provider } = selection;
  if (provider === undefined) {
    const { reason } = selection;
    const unavailable = Effect.fn("ComputerUseService.unavailable")(function* () {
      return yield* new ComputerUseError({ code: "unsupported_capability", reason });
    });
    return ComputerUseService.of({
      status: Effect.succeed({ state: "unavailable", reason }),
      capabilities: unavailable(),
      openPermissions: unavailable,
      resetPermissions: unavailable(),
      listApps: unavailable(),
      launchApp: unavailable,
      listWindows: unavailable,
      snapshot: unavailable,
      action: unavailable,
    });
  }
  const desktop = yield* Semaphore.make(1);
  const baselines = new TreeBaselines();

  const act = Effect.fnUntraced(function* (
    method: ComputerActionMethod,
    params: ComputerActionParams,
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
    const result = withVerification(yield* provider.action(method, params));
    yield* failWhen(contradictedAction(result));
    return baselines.apply(params, result, yield* Clock.currentTimeMillis);
  }, desktop.withPermits(1));

  return ComputerUseService.of({
    status: provider.permissions.pipe(
      Effect.map(({ permissions, sessionLocked }): ComputerUseStatus => ({
        state: "available",
        platform: provider.platform,
        permissions,
        ...(sessionLocked === undefined ? {} : { sessionLocked }),
      })),
      Effect.catch((error) =>
        Effect.succeed<ComputerUseStatus>({ state: "unavailable", reason: error.message }),
      ),
    ),
    capabilities: Effect.map(provider.capabilities, (capabilities) => ({
      ...capabilities,
      supports: {
        ...capabilities.supports,
        observation: { ...capabilities.supports.observation, treeDiff: true },
      },
    })),
    openPermissions: provider.openPermissions,
    resetPermissions: provider.resetPermissions,
    listApps: provider.listApps,
    launchApp: Effect.fn("ComputerUseService.launchApp")(function* (params) {
      yield* failWhen(validateApp(params.app));
      return yield* desktop.withPermits(1)(provider.launchApp(params));
    }),
    listWindows: Effect.fn("ComputerUseService.listWindows")(function* (params) {
      yield* failWhen(validateApp(params.app));
      return yield* provider.listWindows(params);
    }),
    snapshot: Effect.fn("ComputerUseService.snapshot")(function* (params: ComputerObserveParams) {
      yield* failWhen(validateObserveParams(params));
      const read = provider.snapshot(params);
      // Bringing a window forward changes the desktop, so it waits its turn like an action.
      const result = yield* params.restoreWindow === true ? desktop.withPermits(1)(read) : read;
      return baselines.apply(params, result, yield* Clock.currentTimeMillis);
    }),
    action: Effect.fn("ComputerUseService.action")(function* (method, params) {
      yield* Effect.annotateCurrentSpan({ "computer_use.method": method });
      yield* failWhen(validateActionParams(method, params, provider.platform));
      return yield* act(method, params);
    }),
  });
});

const toSelection = <R>(
  provider: Effect.Effect<ComputerProvider, ComputerUseError, R>,
): Effect.Effect<ComputerProviderSelection, never, R> =>
  provider.pipe(
    Effect.map((provider) => ({ provider })),
    Effect.catch((error) => Effect.succeed({ reason: error.message })),
  );

/** Integration point: replace with `toSelection(DesktopScriptProvider.make)`. */
const selectDesktopScriptProvider = Effect.succeed<ComputerProviderSelection>({
  reason: "Computer use is not available on this platform yet.",
});

const selectProvider = Effect.gen(function* () {
  switch (yield* HostProcess.Platform) {
    case "darwin":
      return yield* toSelection(MacosProvider.make());
    case "linux":
    case "win32":
      return yield* selectDesktopScriptProvider;
    default: {
      const unsupported: ComputerProviderSelection = {
        reason: "Computer use is not supported on this operating system.",
      };
      return unsupported;
    }
  }
});

/** @public For tests that supply their own provider. */
export const layerWith = (selection: ComputerProviderSelection) =>
  Layer.effect(ComputerUseService, make(selection));

/** Selecting a provider only looks for its files. The provider starts its helper on first use. */
export const layer = Layer.effect(ComputerUseService, Effect.flatMap(selectProvider, make)).pipe(
  Layer.provide(ProcessRunner.layer),
);
