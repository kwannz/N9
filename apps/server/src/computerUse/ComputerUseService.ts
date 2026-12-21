// 职责：computer use 的唯一服务入口；按宿主平台选择 provider，并串行化会改变桌面的动作。
// 边界：RPC 与 MCP 工具只依赖本服务；授权（设置开关、full-access）由 MCP 层在每次调用时检查。
// 不变量：桌面是全机共享资源，同一时刻只执行一个动作；没有可用 provider 时一律 fail-closed。
import { ComputerUseError, type ComputerUseStatus } from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import type { ComputerProvider } from "./protocol.ts";

export type ComputerUseOperations = Omit<ComputerProvider, "platform" | "permissions">;

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  ComputerUseOperations & { readonly status: Effect.Effect<ComputerUseStatus> }
>()("n9/computerUse/ComputerUseService") {}

/** `undefined` with a reason means this machine has no working provider. */
export type ComputerProviderSelection =
  | { readonly provider: ComputerProvider }
  | { readonly provider?: undefined; readonly reason: string };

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
    capabilities: provider.capabilities,
    openPermissions: provider.openPermissions,
    resetPermissions: provider.resetPermissions,
    listApps: provider.listApps,
    launchApp: Effect.fn("ComputerUseService.launchApp")(
      (params) => provider.launchApp(params),
      desktop.withPermits(1),
    ),
    listWindows: provider.listWindows,
    snapshot: provider.snapshot,
    action: Effect.fn("ComputerUseService.action")(
      (method, params) => provider.action(method, params),
      desktop.withPermits(1),
    ),
  });
});

export const layer = Layer.effect(
  ComputerUseService,
  make({ reason: "Computer use is not available in this build." }),
);
