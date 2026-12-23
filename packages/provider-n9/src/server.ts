// 职责：N9 Harness 的服务端入口：驱动、模型配置、准入探针与 C11 准入缓存的公共出口。
// 边界：modelsConfig 与 settings 的细节留在各自模块；调用方不直接写实例目录。
// 不变量：驱动 kind 固定为 n9，且与 client 定义使用同一个常量；准入缓存只有一个读写实现。
export { N9HarnessDriver, type N9HarnessDriverEnv } from "./server/driver.ts";
export {
  buildN9HarnessModelsConfig,
  encodeN9HarnessModelsConfig,
  modelsConfigApiKey,
  writeN9HarnessModelsConfig,
} from "./server/modelsConfig.ts";
export {
  readN9HarnessAdmissionCache,
  readN9HarnessAdmissionEntry,
  readN9HarnessAdmittedModels,
  readN9HarnessConformanceReport,
  runN9HarnessConformance,
  n9HarnessAdmissionCachePath,
  n9HarnessConformanceCachePath,
  n9HarnessEndpointIdentity,
  writeN9HarnessAdmissionEntry,
  writeN9HarnessConformanceReport,
  type N9HarnessAdmissionCache,
  type N9HarnessAdmissionEntry,
  type N9HarnessAdmissionVerdict,
  type N9HarnessConformanceReport,
} from "./server/conformance.ts";
export {
  makeN9HarnessEndpointTransport,
  requestN9HarnessModelText,
} from "./server/endpointTransport.ts";
export {
  DEFAULT_RETRIEVAL_TOOLS,
  EFFORT_RANK,
  computeStepReasoningEffort,
  type ReasoningEffortLevel,
  type StepReasoningEffortInput,
} from "./server/stepReasoningEffort.ts";
