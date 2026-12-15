// 职责：N9 Harness 的服务端入口：驱动、模型配置、准入探针与 C11 准入缓存的公共出口。
// 边界：modelsConfig 与 settings 的细节留在各自模块；调用方不直接写实例目录。
// 不变量：驱动 kind 固定为 t4，且与 client 定义使用同一个常量；准入缓存只有一个读写实现。
export { T4HarnessDriver, type T4HarnessDriverEnv } from "./server/driver.ts";
export {
  buildT4HarnessModelsConfig,
  encodeT4HarnessModelsConfig,
  modelsConfigApiKey,
  writeT4HarnessModelsConfig,
} from "./server/modelsConfig.ts";
export {
  readT4HarnessAdmissionCache,
  readT4HarnessAdmissionEntry,
  readT4HarnessAdmittedModels,
  readT4HarnessConformanceReport,
  runT4HarnessConformance,
  t4HarnessAdmissionCachePath,
  t4HarnessConformanceCachePath,
  t4HarnessEndpointIdentity,
  writeT4HarnessAdmissionEntry,
  writeT4HarnessConformanceReport,
  type T4HarnessAdmissionCache,
  type T4HarnessAdmissionEntry,
  type T4HarnessAdmissionVerdict,
  type T4HarnessConformanceReport,
} from "./server/conformance.ts";
export {
  makeT4HarnessEndpointTransport,
  requestT4HarnessModelText,
} from "./server/endpointTransport.ts";
