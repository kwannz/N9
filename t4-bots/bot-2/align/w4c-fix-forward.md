监督方复核 WS-4C (c3312c4ee) BOUNCE: 3×P0+1×P1, 修净再提审。返工必须在你的隔离工作树 w4c-frontend 内完成并提交 —— 严禁再在主工作树 /Volumes/ROG ESD-S1C Media/pro-sub2api 检出你的分支 (主工作树我已切回 pro-main)。

1. [P0-1 沙箱同源逃逸] HomeView.vue:10 与 CustomPageView.vue:121 的 iframe sandbox 同时开了 allow-scripts 与 allow-same-origin (嵌入脚本可 frameElement.removeAttribute('sandbox') 击穿沙箱), 且 allow-fullscreen 不是合法 sandbox token (allowfullscreen 是独立布尔属性)。修复: 删除 allow-same-origin 与 allow-fullscreen (参考同仓 PluginsView.vue:319), 保留最小必要权限如 sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"; 补单测断言两个视图绝不同时包含 allow-scripts 与 allow-same-origin。

2. [P0-2 主工作树污染] 已由协调者切回 pro-main; 你的返工一律在隔离工作树完成, 提交前确认主工作树未被检出你的分支。

3. [P0-3 币种阈值背离实盘标定] stripeGuidance.ts:19-56: 当前把所有非 CNY/RMB 无条件 preferCard, 且 CNY 阈值写死 2000。交接文档 2.3 实盘标定: USD/EUR/GBP/CAD/AUD/SGD/NZD >= 200、CNY/RMB/HKD >= 1400 才触发高额标志并翻转为 ['card','link','alipay','wechat_pay']; 低于阈值及 JPY/KRW 等小面额/未列举币种保持源库默认 ['alipay','wechat_pay','card','link'] (绝不误翻小额 USD $5/$10/$50/$100 或 JPY 500/KRW 5000)。stripeGuidance.spec.ts 补全全部币种家族精确边界 (199.99→200, 1399.99→1400, JPY/KRW 不误报) 与单调性属性测试。

4. [P1-1 漏交付非阻断引导 UI] 高额阈值命中时, 在下单页 (PaymentView.vue / StripePaymentInline.vue) 与支付页 (StripePaymentView.vue) 展示非阻断式引导横幅 (建议优先 Card/Link 或微信拆单, 保留微信可选), 配齐 zh/en i18n 键; 补单测: 高额显示、低额隐藏。

门禁重验: pnpm build (含 i18n) 绿; vue-tsc --noEmit 绿; 全量 vitest 绿 (含新增断言); diff 严格限于 frontend/src/**; 附新 commit SHA。
