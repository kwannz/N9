// 职责：P76 准入的单元测试：内置默认实例的解析与唯一准入规则。
// 边界：纯设置计算，不启动 provider、不读写文件。
// 不变量：未知实例拿不到工具；内置默认实例即使没写进设置也能准入。

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { BUILT_IN_DRIVERS } from "../../../provider/builtInDrivers.ts";
import { dynamicWorkflowAdmitted, dynamicWorkflowInstanceConfig } from "./admission.ts";

/**
 * 内置默认实例（Claude/Codex/Pi…）通常不写进 settings.providerInstances；准入必须按默认实例
 * 规则把它们补出来，同时不能凭空造出没有默认实例的驱动（acpRegistry）或未知实例。
 */
describe("dynamic workflow admission", () => {
  const settings = { ...DEFAULT_SERVER_SETTINGS, workflowsEnabled: true, providerInstances: {} };
  const defaultDrivers = new Set(
    BUILT_IN_DRIVERS.filter((driver) => driver.metadata.hasDefaultInstance !== false).map(
      (driver) => driver.driverKind as string,
    ),
  );
  const allDriverIds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind as string);

  // 全称规约：空 settings 下准入当且仅当开关打开且实例 id 是本构建里有默认实例的驱动。
  it("admits exactly the built-in drivers that have a default instance", () => {
    for (const instanceId of ["claudeAgent", "codex", "pi"]) {
      expect(defaultDrivers.has(instanceId)).toBe(true);
    }
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...allDriverIds, "unknown-instance"),
          fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,20}$/u),
        ),
        fc.boolean(),
        (rawInstanceId, workflowsEnabled) => {
          const instanceId = ProviderInstanceId.make(rawInstanceId);
          const known = defaultDrivers.has(rawInstanceId);
          expect(dynamicWorkflowInstanceConfig(settings, instanceId)?.driver).toBe(
            known ? rawInstanceId : undefined,
          );
          expect(dynamicWorkflowAdmitted({ ...settings, workflowsEnabled }, instanceId)).toBe(
            known && workflowsEnabled,
          );
        },
      ),
      { numRuns: 120, seed: 0x3f92_b1d7 },
    );
  });

  it("keeps a stored entry, such as a disabled or customized instance, in charge", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const stored = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: false,
      config: { binaryPath: "/opt/claude" },
    };
    const withEntry = { ...settings, providerInstances: { [instanceId]: stored } };
    expect(dynamicWorkflowInstanceConfig(withEntry, instanceId)).toEqual(stored);
    expect(dynamicWorkflowAdmitted(withEntry, instanceId)).toBe(true);
  });
});
