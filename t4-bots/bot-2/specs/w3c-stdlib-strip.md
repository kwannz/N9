你是 Orca 中被派出的 worker (pi agent)。目标仓库: /Volumes/ROG ESD-S1C Media/pro-sub2api, 基线分支 pro-main (e32decb55, Wave 1 七路已全部签收合入)。NOEXP 商用定制版 sub2api (Go backend)。

任务: Wave 2 WS-3C —— 黑盒第三方库剥离与纯标准库重写 (快速特种切片)。在 WS-1 已剥 4 库 (-87 模块) 基础上, 再物理清除 4 个黑盒依赖的使用点 (开发期间不改 go.mod/go.sum, 合流收尾由协调者统一 go mod tidy 摘除)。

唯一写权限 (不得越界):
- backend/internal/pkg/ttlcache/** (新建): ~120 行确定性标准库分片 sync.RWMutex + 惰性 TTL Map + Rapid PBT, 同时替换 dgraph-io/ristretto (消灭 TinyLFU 异步 Set() 静默丢键隐患与后台协程) 与 patrickmn/go-cache 的仓内使用点;
- backend/internal/config/viper/viper.go: ~100 行标准库 reflect 解码器替换 mitchellh/mapstructure (100% 兼容现有配置键与环境变量);
- backend/internal/service/{api_key_auth_cache_impl,api_key_service,subscription_service,user_group_rate_resolver}*.go: 替换 ristretto 与 go-cache 调用为 ttlcache;
- backend/internal/handler/admin/ops_ws_handler.go: 切至 coder/websocket (统一到既有库)。

注意: gateway_service.go 归 WS-3B, 若其有 1 处 go-cache 引用, 留待 WS-3C 合入后由 WS-3B 1 行切过 —— 你只在自己的文件范围内替换。

刚性红线: 缓存语义等价 (TTL/容量/驱逐行为测试化; 尤其杜绝 ristretto 异步 Set 丢键); 配置解码 100% 兼容 (config_test.go 3.3k 行与 env_reachability_test.go 全绿); 不改变任何可观察行为 (商业计费/轮换/风控); 100% 保存 sub2api 商业逻辑。

规则: 新增/重构源文件顶部附 3–6 行简体中文头注释 (职责/边界与依赖/核心不变量); 仓库无 GitHub remote, 不开 PR, 本地分支 + commit 交付; 不合并其他 worker 分支; 非零测试退出 = 任务失败; 开发期间不改 go.mod/go.sum。

交付门禁: 上述 4 库在仓内代码引用清零 (仅剩 go.mod 声明, 收尾统一摘); make test-unit 100% 绿; integration 编译绿; ttlcache Rapid PBT 全绿 (含容量/TTL/并发驱逐/无静默丢键属性); go build ./cmd/server + go vet ./... 绿。worker_done 时报告 branch + commit SHA + 证据。

Placement: this machine (local), the project pro-sub2api lives here on this Mac.
