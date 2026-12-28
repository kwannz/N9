# OpenClaw 拷贝说明

- 来源：<https://github.com/openclaw/openclaw>，标签 `v2026.12.21`，提交 `65b513ad40242d1357f02104f3d2a30d1681f6d6`
- 协议：MIT，Copyright (c) 2026 OpenClaw Foundation，全文见仓库根目录 `THIRD_PARTY_NOTICES.md`
- 目录结构与上游一致；格式化和 Effect 规则不检查本目录，类型检查照常

## 与上游的差别

所有文件：顶部加了来源说明；`@openclaw/normalization-core/*` 和 `.js` 引入改成本目录内的相对 `.ts` 路径。

| 文件 | 上游行数 | 这里行数 | 其他改动 |
| --- | ---: | ---: | --- |
| `src/agents/identity-file.ts` | 321 | 155 | 只留 IDENTITY.md 的解析与合并；读写磁盘由 n9BotFiles.ts 负责，头像与配置文件相关函数删去 |
| `src/channels/ids.ts` | 58 | 12 | 只留按编号或别名查通道名称；路由与安装目录相关部分删去 |
| `src/channels/bundled-channel-ids.generated.ts` | 155 | 153 | 删去账号路由用的常量 |
| `packages/normalization-core/src/string-coerce.ts` | 114 | 19 | 只留上面两处用到的四个函数 |

## 由 N9 自己承担的部分

- 定时与心跳：到点触发只归 `ScheduledTaskService` 与房间心跳，再带一套调度器会触发两次。
- 技能与 MCP 开关：由 `listAgentTools` 与线程工具开关计算。
- 审批与生命周期：放行由 N9 的审批与权限上限决定；上游的登记与等待和它的网关、数据库绑在一起。
- 插件的下载、安装、执行，以及通道的收发：不做。
