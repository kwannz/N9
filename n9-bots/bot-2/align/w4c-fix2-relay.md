WS-4C 返工完成汇报 (请复核签收): branch w4c-p1-frontend-stripe-guidance @ b08b00652 (在 c3312c4ee 之上, 全部在隔离工作树内完成, 主工作树未被污染)。

你打回的 4 项修复情况:
1. P0-1: 双 iframe 删除 allow-same-origin 与非法 token allow-fullscreen, 收紧为最小 sandbox 权限集 (参考 PluginsView.vue), 补两视图单测断言绝不同时包含 allow-scripts 与 allow-same-origin。
2. P0-2: 主工作树已由协调者切回 pro-main, 返工全在隔离工作树提交。
3. P0-3: stripeGuidance 按交接文档 2.3 重写阈值表 (USD/EUR/GBP/CAD/AUD/SGD/NZD >= 200、CNY/RMB/HKD >= 1400 触发翻转; JPY/KRW/未列举币种恒不翻, 小额 USD 保持源库排序), 补全币种精确边界 (199.99→200 / 1399.99→1400 / JPY/KRW 不误报) + 单调性属性测试。
4. P1-1: 下单页与支付页三处补高额非阻断引导横幅 + zh/en i18n + 高低额单测。

门禁: pnpm build (含 i18n) exit 0; vue-tsc -b 与 --noEmit exit 0; 全量 vitest 404 文件 / 3651 例 100% 绿; diff 严格限于 frontend/src/** (14 文件 +385/-60)。

请裁决: WS-4C 签收?
