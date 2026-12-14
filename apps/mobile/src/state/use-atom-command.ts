// 职责：RN 移动端 atom 命令 hook 的兼容导出入口。
// 边界：实现与 React 绑定在 reactBindings.ts 与 client-runtime/react/atomCommand.ts。
// 不变量：导出同一 useAtomCommand 引用，参数与默认值契约保持不变。
export { useAtomCommand } from "./reactBindings";
