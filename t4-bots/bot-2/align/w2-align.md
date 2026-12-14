规划者已发布总规划。你的任务改为 Wave 1 WS-1: 依赖物理瘦身与标准库替换 (删半先锋)。注意: 大范围删代码主战役 (Wave 2) 暂不启动, 等 Wave 1 验收通过后另派; 你现在只做本 WS。若你已做出本范围外的删除/改动, 先 git checkout 恢复再执行。

独占文件范围: backend/go.mod、backend/go.sum、backend/internal/config/**、引用 alitto/pond/v2 的 3 个池化文件。

任务:
1. go mod tidy 物理清除零代码引用的 zeromicro/go-zero (连带 ~173 个传递模块) 与 pquerna/otp。
2. 用 ~60 行标准库有界 chan + sync.WaitGroup 优雅停机 worker pool 替换 alitto/pond/v2。
3. 用 yaml.v3 + 环境变量反射/结构体映射替换 spf13/viper (531 处 SetDefault 收敛为静态默认结构体), 100% 兼容现有配置键与环境变量。

红线: 不得改变任何可观察行为; 配置加载语义、优雅停机行为、商用/轮换/风控逻辑保持不变。

交付门禁: go.mod 依赖模块总数削减 >65%; 配置加载与优雅停机测试全绿。附 git diff --stat、go build ./cmd/server && go vet ./...、go test -race 相关包原始输出。

其余规则不变: 新增/重构文件顶部附 3–6 行中文头注释; 自己开 PR 管到全绿; 不合并其他 worker 分支; 集成由协调者负责。
