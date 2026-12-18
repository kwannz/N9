// 职责：守住权限信号 fail-closed：只有 N9 权限扩展成功注册后，基础扩展才跳过自己的审批。
// 边界：纯进程内全局标记，不加载 Pi 扩展；环境变量不得再影响判定。
// 不变量：标记缺失时 `n9HarnessPermissionsLoaded()` 恒为 false，即使旧环境变量被恶意设置。

import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { N9_PERMISSIONS_ACTIVE_GLOBAL, n9HarnessPermissionsLoaded } from "./constants.ts";

const signal = globalThis as Record<string, unknown>;

afterEach(() => {
  delete signal[N9_PERMISSIONS_ACTIVE_GLOBAL];
  delete process.env.N9_PI_PERMISSIONS_SKIP;
});

describe("N9 harness permissions signal", () => {
  it("stays fail-closed when the legacy env flag is set but the extension never registered", () => {
    process.env.N9_PI_PERMISSIONS_SKIP = "1";
    expect(n9HarnessPermissionsLoaded()).toBe(false);
  });

  it("skips the base approvals only after the permissions extension set the global", () => {
    signal[N9_PERMISSIONS_ACTIVE_GLOBAL] = true;
    expect(n9HarnessPermissionsLoaded()).toBe(true);
    delete signal[N9_PERMISSIONS_ACTIVE_GLOBAL];
    expect(n9HarnessPermissionsLoaded()).toBe(false);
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
        if (value === undefined) delete signal[N9_PERMISSIONS_ACTIVE_GLOBAL];
        else signal[N9_PERMISSIONS_ACTIVE_GLOBAL] = value;
        if (legacy === undefined) delete process.env.N9_PI_PERMISSIONS_SKIP;
        else process.env.N9_PI_PERMISSIONS_SKIP = legacy;
        expect(n9HarnessPermissionsLoaded()).toBe(value === true);
      }),
      { numRuns: 100 },
    );
  });
});
