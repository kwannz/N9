// 职责：为纯 Node 运行的脚本补上 Vite `?raw` 导入语义（Vite 构建期会把文件内容内联为字符串）。
// 边界：只处理带 `?raw` 的文本导入；由 package.json 的 report:model-visible 入口通过 --import 加载。
// 不变量：同一文件经此加载与经 Vite 得到的默认导出逐字节一致，不读取文件之外的内容。
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    if (!url.includes("?raw")) return nextLoad(url, context);
    const file = new URL(url);
    file.search = "";
    const source = NodeFS.readFileSync(file, "utf8");
    return {
      format: "module",
      source: `export default ${JSON.stringify(source)};`,
      shortCircuit: true,
    };
  },
});
