你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (a5ae36aff)。NOEXP 商用定制版 sub2api 前端 (Vue + Vite)。

唯一写权限: frontend/src/**。严禁触碰后端任何文件。

任务 (生产复盘定位的真实用户可见 bug + 前端加固微修):
1. [P1 真实 bug] 验证码发送错误处理: 当前把 IP 级通用 429 (请求过于频繁, 与验证码无关) 误判为"验证码已发送", 用户实际收不到码却看到成功提示。修复: 区分 429 的响应体/错误码语义 —— 仅在服务端明确表示验证码已发/重复发送时才提示成功; IP 限流或其他 429 提示"请求过于频繁, 请稍后重试"(中英文 i18n 齐全), 不得谎报成功。找出所有发送验证码的调用点 (注册/登录/找回密码等), 统一收敛到一处语义判定 helper。
2. [P2 加固] 检查前端其他把任意 4xx/5xx 当作成功或静默吞掉的调用点 (重点: 支付下单/充值、订阅、兑换码), 发现即修, 每处附一句注释说明原误判风险。
3. [P2 加固] 前端轮询/倒计时类组件若存在固定 setInterval 且未在卸载清理的, 收敛到既有 useSharedClock/composable 并在卸载时清理。

刚性红线: 100% 保留商业视图与功能 (零路由/业务视图删除、零商业配置删改); 严守双定位文案豁免 (terms.html、llms.txt、首页、/pricing/); 不重命名业务组件文件路径; 严禁把 frontend/node_modules 入库。

规则: 新增/重构文件顶部附 3–6 行简体中文头注释; 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 提交前 git status 自查 diff 严格限于 frontend/src/**; 非零测试退出 = 任务失败。

交付门禁: pnpm build (含 i18n 检查) 绿; npx vue-tsc --noEmit 绿; 全量 vitest 100% 绿 (含针对 429 语义判定的新增单测: IP 限流不得提示成功); git diff --stat 核验边界。worker_done 报 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
