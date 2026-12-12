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

## 限制

- 不提供应用内的文本生成（标题、提交信息、评审指南等）。
- 用量统计不包含 T4 Harness。
- 能力画像与准入探针随后续版本提供；当前不做模型能力分档。
- 协议只有录制过夹具的才会出现在下拉里。要新增协议，先补录制脚本与夹具，再打开下拉项。
