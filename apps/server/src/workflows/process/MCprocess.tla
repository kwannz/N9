---- MODULE MCprocess ----
EXTENDS process
\* 安全性模型：计数器无界，用状态约束截断。
CounterBound == messages <= 10 /\ modelSwitches <= 2
\* 活性模型：计数器是只写的，冻结后状态空间有限，无需状态约束。
Frozen(n) == n
====
