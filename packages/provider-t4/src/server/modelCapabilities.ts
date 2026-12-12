// 职责：声明 T4 Harness 模型的通用能力，并读取线程选择里的 ultracode 布尔值。
// 边界：只做纯数据与纯函数；不读写设置、不启动 Pi，也不把 key 或端点带进来。
// 核心不变量：每个 T4 Harness 模型恰好声明一个布尔 ultracode 描述符；用户已声明的同名项优先，
// 读取只认布尔 true，字符串 "true" 与缺失都不算开启。

import {
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t4tools/contracts";
import { createModelCapabilities } from "@t4tools/shared/model";

/** 与 Claude 模型能力、shared/model 的旧档位兼容逻辑共用同一个 id。 */
export const T4_HARNESS_ULTRACODE_OPTION_ID = "ultracode";

const T4_HARNESS_ULTRACODE_DESCRIPTOR: ProviderOptionDescriptor = {
  id: T4_HARNESS_ULTRACODE_OPTION_ID,
  label: "Ultracode",
  type: "boolean",
};

/** 保留用户声明的描述符；没有同名项时追加布尔 ultracode，供输入框渲染开关。 */
export function t4HarnessModelCapabilities(
  capabilities: ModelCapabilities | null,
): ModelCapabilities {
  const descriptors = capabilities?.optionDescriptors ?? [];
  if (descriptors.some((descriptor) => descriptor.id === T4_HARNESS_ULTRACODE_OPTION_ID)) {
    return capabilities ?? { optionDescriptors: [] };
  }
  return createModelCapabilities({
    optionDescriptors: [...descriptors, T4_HARNESS_ULTRACODE_DESCRIPTOR],
  });
}

/** 选项校验与子任务继承都读这个值；只有布尔 true 才算 Ultracode 开启。 */
export function t4HarnessUltracodeEnabled(
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): boolean {
  return (
    options?.some(
      (option) => option.id === T4_HARNESS_ULTRACODE_OPTION_ID && option.value === true,
    ) ?? false
  );
}
