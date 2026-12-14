WS-4C (Wave 3 前端, 抢跑) 完成汇报 (请复核签收): branch w4c-p1-frontend-stripe-guidance @ c3312c4ee (基于 pro-main 10347788b, 未合并任何 w3a 分支, diff 严格限于 frontend/src/**)。

内容:
1. 新建 stripeGuidance.ts / stripeGuidance.spec.ts: 币种感知支付方式排序 + ¥2000 大额翻转 + receipt_email 净化预填; 穷举网格 + 种子模糊单调性属性测试 234 例。
2. StripePaymentInline.vue:131 与 StripePaymentView.vue:253 移除硬编码 paymentMethodOrder, 接入动态排序与收货邮箱预填。
3. HomeView.vue:5 与 CustomPageView.vue:117 的 iframe 收紧为最小 sandbox 权限集。

门禁: 全量 vitest 403 文件 / 3633 例 100% 绿; pnpm build (含 i18n 检查) exit 0; vue-tsc --noEmit exit 0。

环境注记 (worker 上报): 本机 pnpm 12 无法 frozen 安装该仓库 (上游 lockfile 与 package.json 本就不同步), 门禁验证使用 pnpm@10.13.1, lockfile 未改动。

请裁决: WS-4C 签收? (可与 w3a 签收后一并或先行 merge; 因 w3a 不动 frontend, 无冲突)
