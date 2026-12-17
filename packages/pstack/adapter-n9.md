# N9 适配表（pstack 0.15.51）

本文件把 pstack 的 Cursor 专属构造映射到 N9 机制。上游是 `cursor/plugins` 的 pstack 0.15.51（https://github.com/cursor/plugins/tree/main/pstack），原文在 `vendor/` 中原样保存，许可见 `LICENSE`（MIT，Copyright (c) 2026 Lauren Tan），版本戳见 `VERSION`。

`vendor/` 里的 Markdown 统一以 `.md.txt` 后缀保存。仓库格式化器会改写 `.md` 的强调符号与嵌套缩进，这层后缀让原文字节与上游保持一致，同步脚本因此可以做逐字节幂等比较。

## 规则

- 缺失能力不阻塞流程：执行到该步骤时输出单行 `Skipped: <步骤>. <原因>.`，然后继续下一步。
- 不接入 Cursor 私有 API。PR 操作使用仓库的 forge CLI（`gh`，或仓库配置的 `origin pr`）。
- 本表只描述映射。路由、阶段与门禁由 P31 实现；`delegate_task` 的契约注入与角色回退由 P32 实现。

## 映射

| pstack 构造                                            | N9 机制                                                              | 状态     | 归属     |
| ------------------------------------------------------ | -------------------------------------------------------------------- | -------- | -------- |
| `Task` 子代理、`subagent_type: poteto-agent`           | `delegate_task` 新建子线程；流程模式下子任务指令首部内联 worker 契约 | 已映射   | P32      |
| `run_in_background: true`                              | 子线程异步运行，结果以事件回传                                       | 已映射   | P32      |
| `readonly: true`                                       | 只读/计划模式线程；保留工具但禁止写入                                | 已映射   | 既有     |
| `environment: "cloud"`                                 | 隔离 git worktree 中的线程；云代理面板不适用                         | 部分映射 | P32      |
| Cursor Automations、routines、`api2.cursor.sh` webhook | N9 定时任务或人工触发；没有对应 webhook 时跳过                       | 部分映射 | P31      |
| Bugbot                                                 | forge 的 PR 检查与评论线程；PR 无 Bugbot 时跳过该步骤                | 已映射   | 既有     |
| Cursor 内置 PR 工具                                    | `gh pr create` / `origin pr create`；不视为跳过                      | 已映射   | P31      |
| Graphite `gt`                                          | 不要求；栈按 base 分支维护，用 forge CLI 合入                        | 已映射   | P31      |
| `AskQuestion`                                          | 人工门禁；不可逆操作（强推共享分支、部署、删数据、对外消息）恒询问   | 已映射   | P31、P23 |
| `/loop` 唤醒                                           | N9 定时任务或 `watch_pull_request`；无对应机制时用固定间隔的人工触发 | 部分映射 | P31      |
| `~/.cursor/rules/pstack-models.mdc`                    | N9 `roleModels` 设置（每角色一行）；解析与重建见 `src/roleModels.ts` | 已映射   | P30、P31 |
| `~/.cursor/projects/*/agent-transcripts`               | 线程事件与 workflow 运行日志                                         | 已映射   | P03      |
| `control-ui` / `control-cli`（cursor-team-kit）        | N9 自带浏览器与设备验证                                              | 部分映射 | 既有     |
| `/deslop`（cursor-team-kit）                           | 仓库 lint 与 `n9code/no-low-value-comments`                          | 替代     | 既有     |
| Cursor cloud agent 的 dashboard 状态                   | N9 线程状态面板；dashboard 本身不适用                                | 跳过     | —        |

## 已知跳过行的写法

- `Skipped: Cursor Automations. N9 没有 routine webhook，使用定时任务或人工触发。`
- `Skipped: Cursor cloud agent dashboard. N9 以线程与 worktree 状态显示进度。`
- `Skipped: Bugbot. 该 PR 没有 Bugbot 检查或评论。`
- `Skipped: /deslop. cursor-team-kit 不随仓库分发；改用仓库 lint。`
- `Skipped: control-ui. cursor-team-kit 不随仓库分发；改用 N9 的验证入口。`

## 角色表

`roleModels` 沿用 pstack 的每行一个角色格式：

```text
# defaults: 3
# budget: large (xhigh)
bug-fix: inherit-parent
arena runners: opus xhigh, gemini-4-neon-xhigh
```

合法角色固定为 `src/roleModels.ts` 的 `ROLE_LABELS`。单角色写多个值是合法的：逗号分隔的顺序列表既是 panel 角色的席位列表（`arena runners`、`arena cross-judge pool`、`interrogate reviewers`，允许重复席位），也是工作角色的升级梯（如 `feature, refactoring: opus xhigh, opus low`），重建时按书写顺序逐项保留。只有未知角色、重复角色、畸形行、空值与非法模型值（如带引号或缺推理档位）进入 `rejected`，不会进入重建结果；`rebuildRoleModels` 按固定角色顺序输出合法行。
