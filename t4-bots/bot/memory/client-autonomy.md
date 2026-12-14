---
name: client-autonomy
description: Owner delegated all client development to me (Opus plans, Codex executes); report only when everything is done
metadata:
  type: feedback
---

2026-12-01：主人说 client 仓库的开发全部交给我处理，按 docs（repair-plan、execution-manual、execution-prompts 为核心）执行，全部完成后再告诉他。已批准：合并 card1 车道、删“台账=86”断言、清理遗留钥匙串条目；能并行就并行。

**Why:** 主人不想在每个阶段被打扰。
**How to apply:** 文档能推导的决定自己做（记在 item 上），只有需要主人本人操作的授权（如开远程登录、ssh 主机）才问；仍然不 push、不开 PR、不改 AGENTS.md/CLAUDE.md。

2026-12-01 补充：主人说先忽略开远程登录、设置 SSH 主机（N1/N2/U12），SSH 验收记为未测，不要再问。
2026-12-01 补充：网关验收直接调 API（复用已有密钥，不新增）；P11 前新建 ego lite 专用 profile noexp-contract。
