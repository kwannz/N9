// 职责：computer use 在环境侧的状态读取与权限窗口命令，以及三端共用的状态文案。
// 边界：只描述环境所在机器的情况；是否开启、是否有写权限由各客户端的设置页判断。
// 不变量：锁屏时 macOS 会把 Accessibility 误报为缺失，此时不得给出授权按钮。
import {
  type ComputerUseOpenPermissionsResult,
  type ComputerUsePermissionId,
  type ComputerUseStatus,
  type ExecutionEnvironmentCapabilities,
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
    resetComputerUsePermissions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer-use:reset-permissions",
      tag: WS_METHODS.computerUseResetPermissions,
    }),
  };
}

/**
 * Older servers drop `enableAgentComputerUse` and serve no computer use methods, while the missing
 * setting decodes as on. Trust neither the setting nor the status where this is false.
 */
export function supportsComputerUse(config: {
  readonly environment: {
    readonly capabilities: ExecutionEnvironmentCapabilities & { readonly computerUse?: boolean };
  };
}): boolean {
  return config.environment.capabilities.computerUse === true;
}

export interface ComputerUseSetup {
  readonly state: "ready" | "locked" | "permissions" | "unavailable";
  readonly message: string;
  readonly permissions: ReadonlyArray<{
    readonly id: ComputerUsePermissionId;
    readonly granted: boolean;
    readonly label: string;
    readonly stateLabel: string;
    readonly openLabel: string;
  }>;
  /** Clears grants macOS lists but no longer honours, e.g. after the helper's signature changed. */
  readonly canReset: boolean;
}

export function describeComputerUseSetup(
  status: ComputerUseStatus,
  resolve: M = mFallback,
): ComputerUseSetup {
  if (status.state === "unavailable") {
    return {
      state: "unavailable",
      message: resolve(msg`Not available on this computer: ${{ reason: status.reason }}`),
      permissions: [],
      canReset: false,
    };
  }
  const canReset = status.platform === "darwin";
  const missing = status.permissions.filter((permission) => !permission.granted);
  if (status.sessionLocked === true && missing.some(({ id }) => id === "accessibility")) {
    return {
      state: "locked",
      message: resolve(msg("The screen is locked. Unlock the computer to check its permissions.")),
      permissions: [],
      canReset,
    };
  }
  const permissions = status.permissions.map(({ id, granted }) => {
    const label =
      id === "accessibility" ? resolve(msg("Accessibility")) : resolve(msg("Screen Recording"));
    const allowLabel =
      id === "accessibility"
        ? resolve(msg("Allow Accessibility"))
        : resolve(msg("Allow Screen Recording"));
    return {
      id,
      granted,
      label,
      stateLabel: granted
        ? resolve(msg({ context: "permission state" })`Allowed`)
        : resolve(msg("Not granted")),
      openLabel: granted ? resolve(msg`Open ${{ permission: label }}`) : allowLabel,
    };
  });
  return missing.length === 0
    ? { state: "ready", message: resolve(msg("Ready to use.")), permissions, canReset }
    : {
        state: "permissions",
        message: resolve(msg("macOS has to allow N9 Computer Use before agents can use it.")),
        permissions,
        canReset,
      };
}

export function describeComputerUseOpenResult(
  result: ComputerUseOpenPermissionsResult,
  resolve: M = mFallback,
): { readonly title: string; readonly nextStep: string | null } {
  const title =
    result.launchQueued === true
      ? msg("The permission window opens in a few seconds, unless a newer request replaces it")
      : result.launchedHelper || result.openedSettings
        ? msg("Opened the permission window")
        : msg("Computer use permissions are already granted");
  return { title: resolve(title), nextStep: result.nextStep };
}

export function describeComputerUseReset(environment: string, resolve: M = mFallback) {
  return {
    title: resolve(msg("Reset computer use access?")),
    message: resolve(
      msg`This removes the Accessibility and Screen Recording permissions of N9 Computer Use on ${{ environment }}. Agents can't use apps there until someone allows both again at that computer.`,
    ),
  };
}
