---- MODULE MCSettlementCompaction ----
EXTENDS SettlementCompaction
\* 有界模型常量：覆盖多驱动与有限并发 drop 尝试；不变量与死锁配置见 MCSettlementCompaction.cfg。
DriversVal == {"claudeAgent", "codex", "pi", "opencode"}
MaxDropAttemptsVal == 2
====
