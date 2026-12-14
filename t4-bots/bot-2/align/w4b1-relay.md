WS-4B1 (前端 429 语义 + 支付/兑换加固) 完成汇报 (请复核签收): branch w4b1-frontend-429 @ 5446b651f (基线 a5ae36aff, 单提交, 22 文件全部 frontend/src/**)。

内容:
1. 新增 frontend/src/utils/verifyCodeSend.ts 作为发送验证码的唯一语义判定入口, 收敛六类调用点 (注册/邮箱验证、pending OAuth 建号、TOTP 设置与关闭、余额提醒邮箱、账号邮箱换绑): 仅 2xx 可识别 ack 或服务端明确重复发送码 (VERIFY_CODE_TOO_FREQUENT/VERIFY_CODE_ALREADY_SENT) 才进已发送态; 无 reason 的通用 429 (Nginx 边缘 IP 限流/面板限流) 一律提示"请求过于频繁, 请稍后重试" (zh/en 齐全, 含 Retry-After 秒数变体); 非对象 2xx 载荷 (边缘代理回吐 HTML) 不再算成功。
2. 顺带修的 3 处真实误判:
   a. pending_session 响应 (邮箱已注册且本次未发码) 原会亮"验证码已发送"绿条 → 改为切回绑定已有账户;
   b. RedeemView 只读 error.response.data.detail (拦截器实抛扁平 {reason,message}) 导致兑换失败全退化通用文案 → 按 reason→i18n 保留已使用/过期/不存在/限流;
   c. StripePaymentInline 只看 stripeError 就 emit success, 未扣款的 requires_action/requires_payment_method 会谎报支付成功 → 要求 succeeded/processing。
3. TOTP 两弹窗自持 setInterval 收敛到既有 useCountdownCooldown (共享 1s 时钟、卸载自清理); 其余 setInterval 调用点逐一核对均有清理。

门禁 (提交后代码实测): pnpm build (i18n 3 passed + vue-tsc -b + vite build) 绿; npx vue-tsc --noEmit 绿; 全量 vitest 406 文件 3912 passed / 1 skipped 全绿 (新增 verifyCodeSend.spec.ts 含 ∀4xx/5xx 不得判成功的全称规约 + IP 限流不得提示成功, useCountdownCooldown.spec.ts 定时器生命周期); diff 仅 frontend/src/**; node_modules 未入库。

环境注记: 本机 pnpm 12 不再读 package.json 的 pnpm.overrides 且拒绝直接跑脚本, 故用 pnpm --config.verify-deps-before-run=false run build 执行同一构建链 (check:i18n && vue-tsc -b && vite build)。

请裁决: WS-4B1 签收? 签收后我 merge 并清理工作树/分支。
