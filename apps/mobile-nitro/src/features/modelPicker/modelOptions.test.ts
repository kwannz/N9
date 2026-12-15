// 职责：校验模型选择器的两项显隐：Labs → Workflows 关闭时隐藏 ultracode，N9 Harness 关闭时隐藏 t4。
// 边界：纯函数测试，不渲染 UI、不读写设置。
// 不变量：隐藏只作用于展示列表；描述符与已保存的选项值保持原样；已选 t4 永远保留。

import { resolveProviderInstanceDisplayName } from "@n9tools/client-runtime/state/provider-instance-display";
import { ProviderDriverKind, ProviderInstanceId } from "@n9tools/contracts";
import type { ProviderOptionDescriptor } from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { isProviderOffered, visibleProviderOptionDescriptors } from "./modelOptions.ts";

const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
  {
    id: "effort",
    label: "Reasoning",
    type: "select",
    options: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
    currentValue: "high",
  },
  { id: "fastMode", label: "Fast", type: "boolean" },
  { id: "ultracode", label: "Ultracode", type: "boolean", currentValue: true },
];

describe("workflow option visibility", () => {
  it("hides Ultracode while Labs Workflows are off", () => {
    expect(visibleProviderOptionDescriptors(descriptors, false).map((entry) => entry.id)).toEqual([
      "effort",
      "fastMode",
    ]);
    // The saved option value stays in the descriptor list the picker filtered.
    expect(descriptors.map((entry) => entry.id)).toEqual(["effort", "fastMode", "ultracode"]);
  });

  it("keeps the same list while Labs Workflows are on", () => {
    expect(visibleProviderOptionDescriptors(descriptors, true)).toBe(descriptors);
  });
});

describe("t4 harness provider visibility", () => {
  it("names the driver N9 Harness", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("t4"),
        driver: ProviderDriverKind.make("t4"),
      }),
    ).toBe("N9 Harness");
  });

  it("only offers t4 while Labs enables it, and always keeps the current selection", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("t4", "codex", "claudeAgent", "pi"),
        fc.stringMatching(/^[a-z0-9-]{1,8}$/u),
        fc.stringMatching(/^[a-z0-9-]{1,8}$/u),
        fc.boolean(),
        (driver, instanceId, currentInstanceId, t4HarnessEnabled) => {
          const offered = isProviderOffered({
            driver,
            instanceId,
            t4HarnessEnabled,
            currentInstanceId,
          });
          if (driver !== "t4") {
            expect(offered).toBe(true);
            return;
          }
          expect(offered).toBe(t4HarnessEnabled || instanceId === currentInstanceId);
        },
      ),
    );
  });

  it("keeps every non-ultracode descriptor for a t4 model", () => {
    const t4Descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
      { id: "fastMode", label: "Fast", type: "boolean" },
      { id: "ultracode", label: "Ultracode", type: "boolean", currentValue: false },
    ];
    expect(visibleProviderOptionDescriptors(t4Descriptors, false)).toEqual([t4Descriptors[0]]);
    expect(visibleProviderOptionDescriptors(t4Descriptors, true)).toBe(t4Descriptors);
  });
});
