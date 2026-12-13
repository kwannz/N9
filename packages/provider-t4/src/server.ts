// 职责：T4 Harness 的服务端入口，只暴露驱动与其环境类型。
// 边界：modelsConfig 与 settings 的细节留在各自模块；调用方不直接写实例目录。
// 不变量：驱动 kind 固定为 t4，且与 client 定义使用同一个常量。
export { T4HarnessDriver, type T4HarnessDriverEnv } from "./server/driver.ts";
export {
  buildT4HarnessModelsConfig,
  encodeT4HarnessModelsConfig,
  writeT4HarnessModelsConfig,
} from "./server/modelsConfig.ts";
export {
  readT4HarnessConformanceReport,
  t4HarnessConformanceCachePath,
  t4HarnessEndpointIdentity,
} from "./server/conformance.ts";
