// 职责：Nitro 端 Git/VCS 环境原子与动作管理器的兼容导出入口。
// 边界：实例统一在 environmentBindings.ts 创建；本文件不重复绑定运行时。
// 不变量：导出与绑定入口为同一对象引用，外部导入路径保持不变。
export { gitEnvironment, vcsActionManager, vcsEnvironment } from "./environmentBindings.ts";
