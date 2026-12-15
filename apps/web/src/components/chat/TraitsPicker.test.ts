// 职责：TraitsPicker 可见性规则的单元测试：Workflows 关闭时隐藏 Ultracode，但保留其它选项。
// 边界：纯函数测试；不渲染 React、不读设置存储。
// 不变量：hideUltracode 只移除 id 为 ultracode 的描述符，不改变已存的选项值。

import { ProviderDriverKind } from "@n9tools/contracts";
import type { ServerProviderModel } from "@n9tools/contracts";
import { expect, it } from "vite-plus/test";

import { getTraitsSectionVisibility } from "./TraitsPicker";

const provider = ProviderDriverKind.make("claudeAgent");
const model: ServerProviderModel = {
  slug: "test-model",
  name: "test-model",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High" }],
      },
      { id: "ultracode", label: "Ultracode", type: "boolean" },
    ],
  },
};

it("hides the Ultracode descriptor when workflows are off", () => {
  const visible = getTraitsSectionVisibility({
    provider,
    models: [model],
    model: "test-model",
    hideUltracode: true,
  });
  expect(visible.booleanDescriptors.map((descriptor) => descriptor.id)).toEqual([]);
  expect(visible.descriptors.map((descriptor) => descriptor.id)).toEqual(["effort"]);
  expect(visible.showEffort).toBe(true);
});

it("keeps Ultracode by default", () => {
  const visible = getTraitsSectionVisibility({
    provider,
    models: [model],
    model: "test-model",
  });
  expect(visible.booleanDescriptors.map((descriptor) => descriptor.id)).toEqual(["ultracode"]);
});
