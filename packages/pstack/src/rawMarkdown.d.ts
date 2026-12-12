// 职责：声明 Vite 的 `?raw` 导入类型，让 vendored 原文在构建期内联为字符串。
// 边界：只覆盖 `.txt?raw`；vendor 用 `.md.txt` 避免仓库格式化器改写上游原文。
// 不变量：声明必须与 Vite 的 raw 后缀一致，否则解析器拿到的是 URL 而不是原文。
declare module "*.txt?raw" {
  const content: string;
  export default content;
}
