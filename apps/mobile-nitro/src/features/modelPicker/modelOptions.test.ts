// 职责：校验模型选择器在 Labs → Workflows 关闭时隐藏 ultracode 选项描述符。
// 边界：纯函数测试，不渲染 UI、不读写设置。
// 不变量：隐藏只作用于展示列表；描述符与已保存的选项值保持原样。

import type { ProviderOptionDescriptor } from "@t4tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { visibleProviderOptionDescriptors } from "./modelOptions.ts";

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
