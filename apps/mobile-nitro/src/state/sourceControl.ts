// 职责：Nitro 端源码托管与 issue tracker 环境原子的兼容导出入口。
// 边界：实例统一在 environmentBindings.ts 创建；本文件不重复绑定运行时。
// 不变量：导出与绑定入口为同一对象引用，外部导入路径保持不变。
export { issueTrackerEnvironment, sourceControlEnvironment } from "./environmentBindings.ts";
