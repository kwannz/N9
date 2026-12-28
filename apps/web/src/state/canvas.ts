// 职责：Web 端画布环境原子的导出入口。
// 边界：实例统一在 environmentBindings.ts 创建；本文件不重复绑定运行时。
// 不变量：导出与绑定入口为同一对象引用。
export { canvasEnvironment } from "./environmentBindings";
