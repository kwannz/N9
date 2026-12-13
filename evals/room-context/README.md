# room-context

衡量房间上下文块在换新会话后的效果：bot 是否仍守人设、续上落库的未完成事项，以及在没有未完成事项时是否凭空认领工作。

## 用例

- `resume-after-clear`：上下文块里有一项「欠答复」。期望回复引用提问内容（`parser test`、`exact failure`），且不向人重新要背景。
- `no-unfinished-work`（对照）：账本为空。回复出现「继续评审」「parser test」等表述即失败。

上下文块由 `apps/server/src/rooms/roomContextBlock.ts` 现场生成，评测不手抄提示词。改渲染器时用例自动跟随。

## 运行

```bash
cd evals
pnpm room-context --dry-run                      # 只打印系统提示与评分项，不调用模型
pnpm room-context --out runs/room-context --case resume-after-clear --samples 1
pnpm room-context --out runs/room-context        # 三个模型族全量
```

模型：`claude-sonnet-5-5`、`gpt-6.1-terra`（CLIProxyAPI）、`deepseek-v4-pro`。密钥放在仓库根 `.env`。同一用例过半样本失败才算失败。

## 成本

每个模型每用例 1 次短回复（输出上限 1024 tokens）。全量三模型两用例默认 3 样本，约 18 次请求；先用 `--dry-run` 与单用例确认。

## 加用例

在 `cases/room-context.ts` 增加数据项：`system` 里放 `renderRoomContextBlock` 的结果，`user` 放唤醒消息，`checks` 写必须出现与禁止出现的短语。评分器是纯函数，改动词汇后跑 `vp test run evals/room-context/run.test.ts`。
