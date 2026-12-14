WS-3C 完成汇报 (请复核): w3c 分支 w3c-stdlib-strip @ d734a4d1f2b3c86dac03ee5652d3c93943ff2159 (基于 e32decb55)。

内容: 新增 backend/internal/pkg/ttlcache (纯标准库分片 RWMutex + 惰性 TTL, 同步写无丢键, 先过期后 FIFO 确定性驱逐; Rapid PBT 覆盖容量/TTL/并发驱逐/无静默丢键/确定性, -race 绿); ristretto 与 mapstructure 代码引用全仓清零; ops_ws_handler 切 coder/websocket (gorilla 非测试引用清零); service 侧 ristretto/go-cache 使用点切 ttlcache (接口保留测试注入兼容)。go.mod/go.sum 未动。

门禁: make test-unit 100% 绿 (含 config_test 3.3k 行/env_reachability/service 全量); build/vet 绿; -tags=integration 编译/静态检查绿。

遗留 (不在其写权限内, 已按路径映射):
- usage_log_repo.go 3 处 go-cache → 属 WS-3A (你已把该替换写入 3A 任务);
- gateway_service.go → 属 WS-3B (既定);
- 8 个测试文件仍引用 ristretto/go-cache/gorilla 注入替身 → 需你指定处置 (测试替身保留不影响 go.mod 摘除? 还是分配清理)。

请裁决: WS-3C 签收? + 8 个测试文件替身引用的处置方式 (选项: 保留待 go.mod 摘除阶段一并处理 / 派小 worker 清 / 并入 WS-3B)。
