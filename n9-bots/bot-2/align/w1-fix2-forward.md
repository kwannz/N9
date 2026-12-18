监督方复核 WS-2 (033fe5cfb): (a)(b)(d) 已批准 (44ns 精确路径 / *sql.DB 微批 / 100x 口径校准), (c) 需你补 sqlmock 基准对比。但抓到 2 个 P0 + 1 个 P1, 修完并 rebase 到最新 pro-main (a8c30e6d3, 含 WS-4) 后再签收。请按以下修复, 完成后重新 worker_done。

1. [P0-1 热路径接错函数] backend/internal/repository/account_repo.go:2262 vs 2371:
   你把 tryListSchedulableAccountsByGroupAndPlatformHot 接到了第 2371 行 ListModelAvailabilityCandidates (/v1/models 与模型广场目录枚举, ignoreTransientState:true), 而真正的请求级选号热路径 ListSchedulableByGroupIDAndPlatform (第 2262 行) 和 GetByID 完全没动, 仍在跑 4–5 次串行 Ent 查询!
   修复:
   - 给 ListSchedulableByGroupIDAndPlatform (2262) 接入带瞬态冷却过滤的单条 JOIN/LATERAL 热查询, WHERE 严格对齐 Ent queryAccountsByGroup (ignoreTransientState:false) 全部条件:
     1) (a.temp_unschedulable_until IS NULL OR a.temp_unschedulable_until <= $3)
     2) NOT (a.auto_pause_on_expired = TRUE AND a.expires_at IS NOT NULL AND a.expires_at <= $3)
     3) (a.overload_until IS NULL OR a.overload_until <= $3)
     4) (a.rate_limit_reset_at IS NULL OR a.rate_limit_reset_at <= $3)
     5) JOIN groups g_target ON g_target.id = ag.group_id AND g_target.deleted_at IS NULL (防软删分组穿透)
   - 同步把 accounts_hot.sql 的 GetAccountWithProxyAndGroups 接入 accountRepository.GetByID 非事务热路径 (含 LEFT JOIN proxies 全字段水合与 protector.OpenAccount);
   - ListModelAvailabilityCandidates 可保留无瞬态过滤版单 RTT 查询;
   - 补瞬态冷却/软删代理/软删分组过滤一致性单测; 补 1 组 sqlmock 下 ListSchedulableByGroupIDAndPlatform "旧 Ent 多次串行查询 vs 新单条 JOIN/LATERAL" 的 -benchmem 对比数据 (闭环 (c))。

2. [P0-2 u128 溢出回卷免单] backend/internal/service/billing_fixedpoint.go:109-149:
   u128.add (hi := v.hi + o.hi + carry)、u128.mulU64 (hi += v.hi * m, 丢弃 bits.Mul64(v.hi, m) 高位与加法进位)、u128.roundDiv (hi := v.hi + carry) 均无 128 位溢出饱和钳位; 大单价×大 token + multBps != 10000 (Priority 2x/分组倍率) 或多分项相加超 2^128 时按 mod 2^128 回卷为极小值甚至 0 (天价账单静默免单, 违反 w0 已合入的溢出饱和不变量)。
   修复: 三处补无分支/轻量进位溢出检测, 溢出统一饱和为 u128{hi: math.MaxUint64, lo: math.MaxUint64}; 先把分支 rebase 到 a8c30e6d3, 确保 TestImageBillingOverflowSaturatesNeverDropsBill 在 multBps = 20_000 及多分项叠加溢出场景下 100% 饱和不丢账。

3. [P1 价卡缓存 ABA 撕裂串价] backend/internal/service/billing_card_cache.go:114-207:
   槽位 key0/key1/value 三独立原子 + 满 1024 槽 clear() 原地复用 → 无锁读者先读 value 得低价模型 A 价卡, 并发 writer clear() 后写高价模型 B, 读者再读 key0/key1 与 B 匹配 → 把 A 的低价卡错误返回给 B 计费。
   KISS 根治: 封装 type pricingCardCacheEntry struct { key pricingCardCacheKey; card CompiledPriceCard }, 每槽只存 1 个 atomic.Pointer[pricingCardCacheEntry]; 读者单次 e := slot.Load() 后判断 e != nil && e.key == key 返回 &e.card (槽表缩小 3 倍至 8KB, 数学上消除撕裂/ABA)。

4. [P2 中文头注释] 本分支新建/重构的 .go 源文件 (billing_fixedpoint.go、billing_card_cache.go、account_hot.go、usage_log_batch_sql.go 等) 顶部统一补 3–6 行简体中文头注释 (职责 / 边界与依赖 / 核心不变量)。

门禁重验: build/vet 绿; go test -tags=unit ./... 62/62 绿; 相关 race 组绿; 附 sqlmock 选号 -benchmem 对比与新溢出饱和测试输出。rebase 目标: pro-main a8c30e6d3。
