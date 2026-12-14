规划者已发布总规划。你的任务对齐为 Wave 1 WS-6: 隐式不变量形式化证明与反例库扩编 (TLA+ 7 → 15 模型)。若你已做出本范围外的改动, 先 git checkout 恢复再执行。

独占文件范围: backend/formal/tla/**、.github/workflows/backend-ci.yml (仅 TLA+ 门禁步)。

任务 (在现有 7 个 TLA+ 模型基础上新增 8 个规约 + reachability.mjs 穷举状态空间验证 + 至少 3 个新旧协议反例自动证伪):
1. WSSlotAndInflightConservation.tla (WS 多轮异常/断连下槽位与在途预留守恒归零)
2. OAuthRefreshSingleflight.tla (并发 401 单次轮换 refresh_token 单飞互斥 + 无锁令牌雪崩反例)
3. PricingAtFreezeAtomicity.tla (跨峰谷切换时刻准入与结算冻结同一 pricingAt)
4. RedisEpochCacheMonotonicity.tla (epoch 递增防旧回源复活旧余额)
5. UsageBatchDurabilityOnShutdown.tla (微批落库停机/满队列零丢账)
6. AccountRotationCooldownZeroLeak.tla (并发熔断写入、快照同步与选号交错下冷却号零穿透 + 无版本戳覆盖写复活反例)
7. FailoverFingerprintAndProxyIsolation.tla (多跳切号指纹归属一致 + 绑定代理 fail-closed 零直连泄漏 + 未清 context 串号反例)
8. TeamLinkedCircuitBreaker.tla (同 teamID 连续 403 联动保护与去重无死锁)

交付门禁: node backend/formal/tla/reachability.mjs 15 个模型 0 违例 + >=5 个反例证伪全绿, 附原始输出 + git diff --stat。

其余规则不变: 自己开 PR 管到全绿; 不合并其他 worker 分支; 集成由协调者负责。
