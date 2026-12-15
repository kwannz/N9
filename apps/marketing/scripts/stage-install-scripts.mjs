// 职责：把仓库根 scripts/install.{sh,ps1} 拷到站点 public/，供 `curl | sh` 安装。
// 边界：开关读 src/lib/site.ts 的 installScripts（Node 原生剥离类型后直接 import .ts）。
// 不变量：开关关闭时必须删除 public/ 下的旧副本，确保站点绝不分发未启用的安装脚本。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { SITE } from "../src/lib/site.ts";

const marketingDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const repoRoot = NodePath.dirname(NodePath.dirname(marketingDir));
const publicDir = NodePath.join(marketingDir, "public");
NodeFS.mkdirSync(publicDir, { recursive: true });
for (const name of ["install.sh", "install.ps1"]) {
  const target = NodePath.join(publicDir, name);
  if (SITE.installScripts) NodeFS.copyFileSync(NodePath.join(repoRoot, "scripts", name), target);
  else NodeFS.rmSync(target, { force: true });
}
