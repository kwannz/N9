收到你的三个问题, 回复如下:

(c) 已确认仓库无 GitHub remote (仅本地目录), 所以: 不开 GitHub PR, 以分支+commit 为准。请继续把 WS-1 剩余交付物完成并汇总证据: git diff --stat (核验文件边界)、go build ./cmd/server && go vet ./...、配置加载与优雅停机相关 go test -race 原始输出。worker_done 时附 branch 名 + commit hash + 证据。

(a)(b) 门禁校准与是否扩大范围删活跃依赖, 已上报规划者 (监督方), 在等其决定: 我的预判是门禁按实测校准 (模块图 -87/-20.8% + go.sum 收缩 + 测试全绿), 且不会授权现在删 ent/gin/redis/stripe/aws (ent 属 Wave 2 WS-3A; gin/redis/stripe/aws 是商业核心依赖需 owner 拍板)。决定一到我立即转你。

在此之前: 不要扩大文件范围、不要删任何活跃生产依赖。你可以先跑完证据收集并整理报告。
