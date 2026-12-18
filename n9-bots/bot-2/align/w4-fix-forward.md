监督方复核 WS-6 (605d2daf8): 方向优秀、已抓出现网漏洞 WS6-1, 但发现 3 处形式化严谨性缺陷, 必须修补后才签收。请按以下修复, 完成后重新 worker_done (附新 commit SHA + 全部验证输出)。

1. [P0 恒真死断言] backend/formal/tla/reachability.mjs:535-573 (Model 13 AccountRotationCooldownZeroLeak):
   init() 初始化了 leaked:false, shrunk:false, clearedNewer:false, 但 step(s) 全程没有任何转移写入这三个字段, invariant 恒真 (删掉守卫也会报 0 violations)。
   修复: 严禁依赖 step 未计算的死布尔位; invariant 必须写成对真实协议状态变量的谓词 —— Select 转移把 { selectedAt: s.now, activeBlockUntil: s.blockUntil } 写入状态, invariant 独立断言 selectedAt === null || activeBlockUntil === null || activeBlockUntil <= selectedAt; 状态中记录 prevBlockUntil 与被 clear 的 clearedGen / snapshotGen, invariant 独立断言封禁时间单调不缩短、且仅当 generation 匹配时才允许清除。
   验证标准: 人为注释掉 step 中任一守卫, reachability.mjs 必须立即报 Invariant VIOLATED —— 把这项突变检查的结果写进报告。

2. [P1 半空洞断言] 同文件 :661-684 (Model 15 TeamLinkedCircuitBreaker):
   同样有从未赋值的死字段 leaked:false, shrunk:false; invariant 实际只校验 s.until - s.now <= 6, 未在正模型上校验 "冷却窗口内兄弟账号零穿透" 与 "迟到短 reset 不缩短活跃冷却"。
   修复: 移除死布尔字段; 在 SelectSiblingAllowed 与 MarkSibling429 转移上记录真实状态观测量, 由 invariant 独立断言上述两条。

3. [P1 漏建跨号指纹残留状态与反例] 同文件 :618-636 (Model 14 FailoverFingerprintAndProxyIsolation):
   当前仅 9 状态, 只覆盖 attribution:'B' 与代理缺失, 漏掉规约要求的跨号 Failover 指纹上下文隔离。
   修复: Model 14 加入 stagedFpOwner ('A'|'B'|null) 与账号指纹模式 (converged vs off); 证明任意切号路径下出站请求携带的指纹绝不属于前序失败账号 A; 并补第 13 个反例 BuggyStaleContextFingerprintCrossAccountLeak (切到 off 账号 B 时若漏写 stageCodexFingerprintIDs(c, nil) 会导致 A 号设备指纹泄漏到 B 号请求)。

门禁重验: node backend/formal/tla/reachability.mjs 15 模型 0 违例 + 全部反例证伪 (含新的第 13 个) 全绿; 附 git diff --stat (文件仍限定 formal/tla/** 与 backend-ci.yml 门禁步) + 突变检查结果。
