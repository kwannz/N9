# T4 Harness（自定义端点）

T4 Harness 让 T4 用一个自定义 API 端点跑 agent 回合。它复用 Pi 运行时，把端点的基地址、协议与密钥映射成该实例专属的 Pi 模型配置；每个实例有独立目录，互不共享模型或密钥。

此功能仍在 Labs 中。先在 **设置 → Labs** 打开 **T4 Harness**，之后才能在 **设置 → Providers** 里添加实例。

## 添加实例

1. 安装 Pi（**0.84.3+**），或用 **Binary path** 指向 `pi` 可执行文件。
2. 打开 Labs 里的 **T4 Harness**，然后在 Providers 里添加一个实例。
3. 填写：
   - **Endpoint URL**：端点基地址，例如 `https://api.deepseek.com` 或 `https://api.deepseek.com/anthropic`。
   - **Protocol**：端点支持的线协议。下拉只提供已录制夹具的协议：OpenAI Chat Completions、Anthropic Messages、OpenAI Responses。Google Generative AI 在凭据与录制就绪前不开放。
   - **API key**：只保存在主机上，返回客户端的设置快照只显示「已保存」。把 Endpoint URL 改到另一个源后，已保存的密钥会被清空并要求重填。
4. 在实例的模型列表里添加模型。模型 ID 原样发给端点；T4 内部把每个模型暴露为 `t4-harness/<模型 ID>`。

## 协议与端点路径

| Protocol                | Pi API               | 请求路径（相对 Endpoint URL） |
| ----------------------- | -------------------- | ----------------------------- |
| OpenAI Chat Completions | `openai-completions` | `/chat/completions`           |
| Anthropic Messages      | `anthropic-messages` | `/v1/messages`                |
| OpenAI Responses        | `openai-responses`   | `/responses`                  |

例如 DeepSeek：

- OpenAI 兼容：Endpoint URL 填 `https://api.deepseek.com`，模型填 `deepseek-flash`。
- Anthropic 兼容：Endpoint URL 填 `https://api.deepseek.com/anthropic`，模型填 `deepseek-flash` 或 `deepseek-v4-pro`。

端点必须由你信任。T4 不校验端点返回的内容，端点可以看到发给它的提示词、工具定义与工具结果。

## 安全边界

- 密钥只写进实例目录里的 Pi 配置（权限 `0600`），不会进入下发给客户端的设置快照、日志、追踪、事件或子进程环境变量。
- 每个实例的 Pi 使用独立 agent 目录；环境里同名或其他厂商的密钥不会被该实例采用。
- 端点地址与密钥绑定：保存后把 Endpoint URL 改成不同源，旧密钥会被清空。托管策略锁定 `baseUrl` 时，用户改不动它。
- Labs 开关关闭时驱动不可运行；已有实例仍会列在 Providers 里，便于删除或导出数据。

## 模型准入测试

在 T4 Harness 实例的 **Model admission** 区间选择一个已配置的模型：

- **Check this model** 按端点协议直接运行 C1–C10 探针，显示 A/B/C 档位与未通过项。C 档模型不能在线程里启动流程模式。
- **Check workflow authoring (C11)** 只检查模型能否照作者指南写出可运行的动态 workflow。未通过 C11 的 T4 Harness 模型看不到动态 workflow 工具；通过后下一次工具列表请求即生效，不需要重启服务。

这些测试会消耗该实例保存的 API 密钥的 token。运行结果显示探针数与 token 量级估计，以及实际用量与耗时。C8（上下文溢出恢复）无法在线路层构造，会记为未通过，直到在 agent 会话里采样。

报告按（实例，模型）写入主机缓存，不进入设置。改动 Endpoint URL 或协议后旧档位自动失效。同一实例同时只允许一轮测试。

## 项目规则

T4 Harness 会读取工作区里的 `.claude/rules/*.md`。规则文件用 frontmatter 声明生效路径：

```markdown
---
paths:
  - "src/**"
---

修改 src/ 时优先复用现有辅助函数。
```

`paths` 可以写成 YAML 列表、内联数组或单个字符串，按工作区根目录的相对路径匹配；子目录中的 `.claude/rules` 也会被发现（最多向下 4 层）。没有 `paths` 的文件会被忽略。

规则不会预先进入系统提示：只有模型读到匹配路径的文件后，规则才会被加入上下文，因此不相关的任务不受影响。目录或文件读取失败不会影响本回合。

## 限制

- 不提供应用内的文本生成（标题、提交信息、评审指南等）。
- 用量统计不包含 T4 Harness。
- 协议只有录制过夹具的才会出现在下拉里。要新增协议，先补录制脚本与夹具，再打开下拉项。
