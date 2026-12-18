你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (10347788b)。NOEXP 商用定制版 sub2api (前端 Vue + Vite)。

任务: Wave 3 WS-4C —— 生产交接文档 P1 前端项 (纯前端, 与并行中的 w3a 脱 Ent 零文件冲突)。

唯一写权限 (不得越界): frontend/src/**。

任务清单 (来自生产实战交接文档 gap 审计):
1. 新建 stripeGuidance.ts + stripeGuidance.spec.ts: 币种感知的支付方式排序与大额翻转逻辑, 附单调性属性测试 (对任意金额/币种输入, 排序结果满足既定单调规则)。
2. StripePaymentInline.vue:131 与 StripePaymentView.vue:253: 移除硬编码 paymentMethodOrder: ['alipay','wechat_pay','card','link'], 接入 stripeGuidance.ts 动态排序, 并补收货邮箱预填 (与后端 receipt_email 净化联动的前端预填逻辑)。
3. CustomPageView.vue:117 与 HomeView.vue:5 的 iframe 加 sandbox 隔离属性 (收紧为最小权限集, 不影响既有嵌入内容正常渲染)。

刚性红线: 100% 保留商业视图与功能 (零路由/业务视图删除、零商业配置删改); 严守港澳内地与全球双定位文案豁免 (terms.html、llms.txt、首页、/pricing/); 不重命名业务组件文件路径 (保护上游 Wei-Shaw/sub2api 拓扑); 严禁把 frontend/node_modules 入库。

规则: 新增/重构文件顶部附 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量); 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支 (w3a 并行中); 提交前 git status 自查 diff 严格限于 frontend/src/**; 非零测试退出 = 任务失败。

交付门禁: pnpm build 绿 (含 i18n 检查); npx vue-tsc --noEmit 绿; 全量 vitest 100% 绿 (含新 stripeGuidance.spec.ts); git diff --stat 核验边界。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
