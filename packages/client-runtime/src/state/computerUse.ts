// 职责：computer use 在环境侧的状态读取与权限窗口命令，以及三端共用的状态文案。
// 边界：只描述环境所在机器的情况；是否开启、是否有写权限由各客户端的设置页判断。
// 不变量：锁屏时 macOS 会把 Accessibility 误报为缺失，此时不得给出授权按钮。
import {
  type ComputerUsePermissionId,
  type ComputerUseStatus,
  WS_METHODS,
} from "@n9tools/contracts";
import type { Atom } from "effect/reactivity";
import { type M, mFallback, msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createComputerUseAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Read again on focus: a permission is granted in System Settings, which reports nothing. */
    computerUseStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:computer-use:status",
      tag: WS_METHODS.computerUseStatus,
      staleTimeMs: 5_000,
    }),
    openComputerUsePermissions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer-use:open-permissions",
      tag: WS_METHODS.computerUseOpenPermissions,
    }),
  };
}

export interface ComputerUseSetup {
  readonly state: "ready" | "locked" | "permissions" | "unavailable";
  readonly message: string;
  readonly missing: ReadonlyArray<{
    readonly id: ComputerUsePermissionId;
    readonly grantLabel: string;
  }>;
}

export function describeComputerUseSetup(
  status: ComputerUseStatus,
  resolve: M = mFallback,
): ComputerUseSetup {
  if (status.state === "unavailable") {
    return {
      state: "unavailable",
      message: resolve(msg`Not available on this computer: ${{ reason: status.reason }}`),
      missing: [],
    };
  }
  const missing = status.permissions.filter((permission) => !permission.granted);
  if (status.sessionLocked === true && missing.some(({ id }) => id === "accessibility")) {
    return {
      state: "locked",
      message: resolve(msg("The screen is locked. Unlock the computer to check its permissions.")),
      missing: [],
    };
  }
  if (missing.length === 0) {
    return { state: "ready", message: resolve(msg("Ready to use.")), missing: [] };
  }
  return {
    state: "permissions",
    message: resolve(msg("macOS has to allow N9 Computer Use before agents can use it.")),
    missing: missing.map(({ id }) => ({
      id,
      grantLabel:
        id === "accessibility"
          ? resolve(msg("Allow Accessibility"))
          : resolve(msg("Allow Screen Recording")),
    })),
  };
}
