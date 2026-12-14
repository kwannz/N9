你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (0ad9a9abd, 已含 WS-3B-Part1)。NOEXP 商用定制版 sub2api (前端 Vue + Vite)。

任务: Wave 2 WS-3B 续做 w3b3 —— 前端无损去重瘦身 (监督方裁定: 解除机械 -25k 死线, 改为 "100% 商业功能与业务视图零删减前提下的精准去重", 无损净减多少如实交付多少)。

唯一写权限 (不得越界): frontend/src/**。

刚性禁区: 零路由/业务视图删除; 零商业配置项删除; 严守港澳内地与全球双定位文案豁免 (terms.html、llms.txt、首页、/pricing/); 不重命名业务组件文件路径 (保护上游 Wei-Shaw/sub2api 拓扑)。

精准去重靶点 (监督方实测的最大复制粘贴源):
1. frontend/src/components/account/CreateAccountModal.vue (7,813 行)、EditAccountModal.vue (6,674 行)、BulkEditAccountModal.vue (2,558 行) 合计 17,045 行 —— 抽取三弹窗共用的: 平台凭据表单片段、代理绑定选择器、模型映射编辑器、表单校验 composable。
2. 全仓搜索确认 0 引用的废弃工具函数与孤立未使用小组件 (逐一给出引用证据再删)。
3. 重复定时器收敛至既有共享时钟 (useSharedClock)。

规则: 新增/重构源文件顶部附 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量); 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 提交前 git status 自查 diff 严格限于 frontend/src/**, 严禁把 frontend/node_modules 入库 (它是 symlink, 勿 git add); 非零测试退出 = 任务失败。

交付门禁: pnpm build 绿; npx vue-tsc --noEmit 绿; 全量 vitest (402 文件 3397 测试) 100% 绿; git diff --stat 核验边界 + 净减行数如实统计; 每个删除附 0 引用证据。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
