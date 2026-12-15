// 职责：守住权限信号 fail-closed：只有 N9 权限扩展成功注册后，基础扩展才跳过自己的审批。
// 边界：纯进程内全局标记，不加载 Pi 扩展；环境变量不得再影响判定。
// 不变量：标记缺失时 `t4HarnessPermissionsLoaded()` 恒为 false，即使旧环境变量被恶意设置。

import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { T4_PERMISSIONS_ACTIVE_GLOBAL, t4HarnessPermissionsLoaded } from "./constants.ts";

const signal = globalThis as Record<string, unknown>;

afterEach(() => {
  delete signal[T4_PERMISSIONS_ACTIVE_GLOBAL];
  delete process.env.T4_PI_PERMISSIONS_SKIP;
});

describe("N9 harness permissions signal", () => {
  it("stays fail-closed when the legacy env flag is set but the extension never registered", () => {
    process.env.T4_PI_PERMISSIONS_SKIP = "1";
    expect(t4HarnessPermissionsLoaded()).toBe(false);
  });

  it("skips the base approvals only after the permissions extension set the global", () => {
    signal[T4_PERMISSIONS_ACTIVE_GLOBAL] = true;
    expect(t4HarnessPermissionsLoaded()).toBe(true);
    delete signal[T4_PERMISSIONS_ACTIVE_GLOBAL];
    expect(t4HarnessPermissionsLoaded()).toBe(false);
  });

  it("∀ marker value and legacy env: only the literal true marker opens the gate", () => {
    const marker = fc.oneof(
      fc.boolean(),
      fc.constantFrom<unknown>(undefined, null, 0, 1, "", "true", "1", {}, []),
      fc.string(),
      fc.integer(),
    );
    const legacyEnv = fc.option(fc.string(), { nil: undefined });
    fc.assert(
      fc.property(marker, legacyEnv, (value, legacy) => {
        if (value === undefined) delete signal[T4_PERMISSIONS_ACTIVE_GLOBAL];
        else signal[T4_PERMISSIONS_ACTIVE_GLOBAL] = value;
        if (legacy === undefined) delete process.env.T4_PI_PERMISSIONS_SKIP;
        else process.env.T4_PI_PERMISSIONS_SKIP = legacy;
        expect(t4HarnessPermissionsLoaded()).toBe(value === true);
      }),
      { numRuns: 100 },
    );
  });
});
