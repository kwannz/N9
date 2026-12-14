---- MODULE MCdynamicWorkflow ----
EXTENDS dynamicWorkflow

\* 日常秒级验证用的小日志：含 2 条 completed（跨 group 0/1）与 1 条 failed（group 2），
\* 使 BusyGroup、NoSkipAcrossSequentialCalls 的 i>1 内层蕴含及 Release 多 pending DoneAt 比较可达。
QuickJournal == << [status |-> "completed", group |-> 0],
                   [status |-> "completed", group |-> 1],
                   [status |-> "failed", group |-> 2] >>
====
