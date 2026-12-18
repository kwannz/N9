监督方跨切片防 503 预警 (重要, 必须纳入你的 WS-2 实现):

WS-4 (w5) 的选号四层门控 openAIBoundProxyBindingVetoReason 要求: 凡 account.ProxyID != nil 的完整候选账号必须携带非空且 active 的 account.Proxy, 否则直接否决为 proxy_binding_missing。Redis scheduler_cache 的轻量快照 sched:meta:<id> 因 ProxyID == nil 不受影响, 水合 sched:acc:<id> 带完整 Proxy; 但基线 accounts_hot.sql 的 ListSchedulableAccountsByGroupAndPlatform 目前只查 a.proxy_id, 没有 LEFT JOIN proxies (没有水合 Proxy 对象、status、expires_at)。

若你用该 SQL 直接构造 ProxyID != nil && Proxy == nil 的 Account 交给选号器, WS-4 合入后所有绑定代理的账号会 100% 被否决 → 全局 503。

要求: 在你的热路径列表 SQL 中同步 LEFT JOIN proxies 水合 Proxy (含 status / expires_at), 与 WS-4 语义对齐; 你的选号 P99 <0.2ms 门禁仍须达成 (单条 JOIN 内完成, 不要引入额外查询)。完成后在报告中注明 accounts_hot.sql 已水合 proxies 字段。
