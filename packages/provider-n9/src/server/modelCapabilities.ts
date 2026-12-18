// 职责：声明 N9 Harness 模型的通用能力，并读取线程选择里的 ultracode 布尔值。
// 边界：只做纯数据与纯函数；不读写设置、不启动 Pi，也不把 key 或端点带进来。
// 核心不变量：只有显式通过 C11 的模型才声明布尔 ultracode 描述符（准入失败时连用户声明项也隐藏）；
// 读取只认布尔 true，字符串 "true" 与缺失都不算开启。

import {
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@n9tools/contracts";
import { createModelCapabilities } from "@n9tools/shared/model";

/** 与 Claude 模型能力、shared/model 的旧档位兼容逻辑共用同一个 id。 */
export const N9_HARNESS_ULTRACODE_OPTION_ID = "ultracode";

const N9_HARNESS_ULTRACODE_DESCRIPTOR: ProviderOptionDescriptor = {
  id: N9_HARNESS_ULTRACODE_OPTION_ID,
  label: "Ultracode",
  type: "boolean",
};

/**
 * C11 通过时才声明 ultracode 开关；未通过（含尚未运行）时连用户声明的同名项一起隐藏，
 * 因为计划要求这类模型“不显示 Ultracode 开关”，保留一个同名描述符同样会渲染开关。
 */
export function n9HarnessModelCapabilities(
  capabilities: ModelCapabilities | null,
  admission: { readonly ultracode: boolean },
): ModelCapabilities {
  const descriptors = capabilities?.optionDescriptors ?? [];
  if (!admission.ultracode) {
    if (!descriptors.some((descriptor) => descriptor.id === N9_HARNESS_ULTRACODE_OPTION_ID)) {
      return capabilities ?? { optionDescriptors: [] };
    }
    return createModelCapabilities({
      ...capabilities,
      optionDescriptors: descriptors.filter(
        (descriptor) => descriptor.id !== N9_HARNESS_ULTRACODE_OPTION_ID,
      ),
    });
  }
  if (descriptors.some((descriptor) => descriptor.id === N9_HARNESS_ULTRACODE_OPTION_ID)) {
    return capabilities ?? { optionDescriptors: [] };
  }
  return createModelCapabilities({
    optionDescriptors: [...descriptors, N9_HARNESS_ULTRACODE_DESCRIPTOR],
  });
}

/** 选项校验与子任务继承都读这个值；只有布尔 true 才算 Ultracode 开启。 */
export function n9HarnessUltracodeEnabled(
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): boolean {
  return (
    options?.some(
      (option) => option.id === N9_HARNESS_ULTRACODE_OPTION_ID && option.value === true,
    ) ?? false
  );
}
