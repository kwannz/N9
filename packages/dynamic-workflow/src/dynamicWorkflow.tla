---------------------------- MODULE dynamicWorkflow ----------------------------
(* 职责：把 packages/dynamic-workflow 的运行状态机（并发、重放、预算、看门狗）写成可模型检验的规格。 *)
(* 边界：只建模宿主与沙箱之间的可观测量；不建模 QuickJS 内部、不建模字符串签名，用日志下标代替匹配。 *)
(* 不变量：活跃代理不超并发上限，缓存的命中只来自已完成条目且一旦关闭不再打开， *)
(*         受追踪的预算永远不超支，看门狗一旦触发就锁存并且只允许走向终态。 *)
(*                                                                         *)
(* Run with an OpenJ9/Temurin JDK 17+ (TLC needs a working JVM):            *)
(*   java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC \                   *)
(*        -config dynamicWorkflow.cfg dynamicWorkflow.tla                   *)
(* Expected: Model checking completed. No error has been found.             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Agents, MaxConcurrency, MaxAgents, MaxItems, BatchSize,
          MaxWorkflowCalls, TotalBudget, IdleLimit, OldJournal

(* 完整常量组合的默认旧日志；MC 包装模块可换用更小的有界日志做秒级日常验证。 *)
OldJournalDefault == << [status |-> "completed", group |-> 0],
                        [status |-> "completed", group |-> 0],
                        [status |-> "failed", group |-> 1],
                        [status |-> "completed", group |-> 2] >>

(* 首轮的完成序：重放按它逐个放行缓存结果，才能复现首轮的交错。 *)
DoneAt == << 3, 0, 1, 2 >>

ASSUME MaxConcurrency \in Nat /\ MaxConcurrency >= 1
ASSUME MaxAgents \in Nat /\ MaxAgents >= 1
ASSUME MaxItems \in Nat /\ MaxItems >= 1
ASSUME BatchSize \in Nat
ASSUME MaxWorkflowCalls \in Nat
ASSUME TotalBudget \in Nat
ASSUME IdleLimit \in Nat /\ IdleLimit >= 1
ASSUME ItemBound == BatchSize <= MaxItems

VARIABLES runState, agentStatus, agentCopies, started, workflowCalls,
          consumed, cacheHits, replayActive, everDisabled,
          openBatches, everOpenBatches, pending, everBusy,
          spent, usageTracked, unreported, rejected,
          interrupt, stall

vars == <<runState, agentStatus, agentCopies, started, workflowCalls,
          consumed, cacheHits, replayActive, everDisabled,
          openBatches, everOpenBatches, pending, everBusy,
          spent, usageTracked, unreported, rejected,
          interrupt, stall>>

Terminal == runState \in {"stopped", "completed", "failed"}
StutterAtTerminal == Terminal /\ UNCHANGED vars
RunningStates == {"running", "paused"}
JournalGroups == {OldJournal[i].group : i \in 1..Len(OldJournal)}
Unconsumed == (1..Len(OldJournal)) \ consumed

Init ==
    /\ runState = "running"
    /\ agentStatus = [a \in Agents |-> "idle"]
    /\ agentCopies = [a \in Agents |-> 0]
    /\ started = 0
    /\ workflowCalls = 0
    /\ consumed = {}
    /\ cacheHits = 0
    /\ replayActive = TRUE
    /\ everDisabled = FALSE
    /\ openBatches = {}
    /\ everOpenBatches = {}
    /\ pending = {}
    /\ everBusy = {}
    /\ spent = 0
    /\ usageTracked = TRUE
    /\ unreported = 0
    /\ rejected = 0
    /\ interrupt = "idle"
    /\ stall = 0

ActiveCount == Cardinality({a \in Agents : agentStatus[a] = "active"})

\* 一个分组仍算「顺序不可比」：本轮批次开着，或组里还有认领后尚未释放的调用。
BusyGroup(g) == g \in openBatches \/ \E i \in pending : OldJournal[i].group = g

\* 预算守卫：只看“是否已花到上限”，调用本身由调用方决定；受追踪时绝不越线。
BudgetHeadroom(cost) == ~usageTracked \/ spent + cost <= TotalBudget

StartAgent(a, cost) ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ agentStatus[a] = "idle"
    /\ started < MaxAgents
    /\ ActiveCount < MaxConcurrency
    /\ BudgetHeadroom(cost)
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "active"]
    /\ agentCopies' = [agentCopies EXCEPT ![a] = agentCopies[a] + 1]
    /\ started' = started + 1
    /\ spent' = spent + cost
    /\ UNCHANGED <<runState, workflowCalls, consumed, cacheHits, replayActive,
                   everDisabled, openBatches, everOpenBatches, usageTracked,
                   unreported, rejected, interrupt, stall, pending, everBusy>>

\* 端点不上报用量：账本只记“没拿到用量”，连续三次后预算指令不再生效。
StartUnreportedAgent(a) ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ agentStatus[a] = "idle"
    /\ started < MaxAgents
    /\ ActiveCount < MaxConcurrency
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "active"]
    /\ agentCopies' = [agentCopies EXCEPT ![a] = agentCopies[a] + 1]
    /\ started' = started + 1
    /\ unreported' = unreported + 1
    /\ usageTracked' = IF unreported + 1 >= 3 THEN FALSE ELSE usageTracked
    /\ UNCHANGED <<runState, workflowCalls, consumed, cacheHits, replayActive,
                   everDisabled, openBatches, everOpenBatches, spent,
                   rejected, interrupt, stall, pending, everBusy>>

\* 预算到顶后的第 N 次 agent() 被入口守卫拒绝：不派代理、不占调用配额。
RejectAgent ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ usageTracked
    /\ spent >= TotalBudget
    /\ rejected < MaxAgents
    /\ rejected' = rejected + 1
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, replayActive, everDisabled,
                   openBatches, everOpenBatches, spent, usageTracked,
                   unreported, interrupt, stall, pending, everBusy>>

FinishAgent(a) ==
    /\ agentStatus[a] = "active"
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "done"]
    /\ UNCHANGED <<runState, agentCopies, started, workflowCalls, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

FailAgent(a) ==
    /\ agentStatus[a] = "active"
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "failed"]
    /\ UNCHANGED <<runState, agentCopies, started, workflowCalls, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

\* 每次 workflow() 都占一次运行级配额；超限的调用在 host 函数里直接抛错。
StartWorkflow ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ workflowCalls < MaxWorkflowCalls
    /\ workflowCalls' = workflowCalls + 1
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

\* parallel()/pipeline() 打开一个批次：该批成员的完成顺序在两轮之间不可比。
OpenBatch(g) ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ g \in JournalGroups
    /\ g \notin openBatches
    /\ BatchSize <= MaxItems
    /\ openBatches' = openBatches \cup {g}
    /\ everOpenBatches' = everOpenBatches \cup {g}
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, replayActive, everDisabled, spent,
                   usageTracked, unreported, rejected, interrupt, stall, pending, everBusy>>

CloseBatch(g) ==
    /\ g \in openBatches
    /\ openBatches' = openBatches \ {g}
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, replayActive, everDisabled,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

\* 命中一个已完成条目：只允许跳过同批次条目，或本轮仍开着/曾开过批次的条目。
Claim(i) ==
    /\ runState = "running"
    /\ replayActive
    /\ i \in 1..Len(OldJournal)
    /\ i \notin consumed
    /\ OldJournal[i].status = "completed"
    /\ \A j \in 1..(i-1) :
         j \in consumed
         \/ (OldJournal[j].status = "completed"
             /\ (OldJournal[j].group = OldJournal[i].group
                 \/ BusyGroup(OldJournal[j].group)))
    /\ consumed' = consumed \cup {i}
    /\ pending' = pending \cup {i}
    /\ everBusy' = everBusy \cup {OldJournal[i].group}
    /\ cacheHits' = cacheHits + 1
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   replayActive, everDisabled, openBatches, everOpenBatches,
                   spent, usageTracked, unreported, rejected, interrupt, stall>>

\* 放行缓存结果：只允许完成序最小的那一项，其他待释放的继续排队。
Release(i) ==
    /\ runState \in RunningStates
    /\ i \in pending
    /\ \A j \in pending : DoneAt[j] >= DoneAt[i]
    /\ pending' = pending \ {i}
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, everBusy>>

\* 失败/未完成的条目一碰到就重跑它以及其后全部调用，缓存永久关闭。
DisableOnBadEntry(i) ==
    /\ runState = "running"
    /\ replayActive
    /\ i \in 1..Len(OldJournal)
    /\ i \notin consumed
    /\ OldJournal[i].status /= "completed"
    /\ replayActive' = FALSE
    /\ everDisabled' = TRUE
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, openBatches, everOpenBatches, spent,
                   usageTracked, unreported, rejected, interrupt, stall, pending, everBusy>>

\* 脚本改了一个调用：签名不再匹配，同样永久关闭缓存。
Mismatch ==
    /\ runState = "running"
    /\ replayActive
    /\ replayActive' = FALSE
    /\ everDisabled' = TRUE
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, openBatches, everOpenBatches, spent,
                   usageTracked, unreported, rejected, interrupt, stall, pending, everBusy>>

Pause ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ runState' = "paused"
    /\ UNCHANGED <<agentStatus, agentCopies, started, workflowCalls, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

Resume ==
    /\ runState = "paused"
    /\ interrupt = "idle"
    /\ runState' = "running"
    /\ UNCHANGED <<agentStatus, agentCopies, started, workflowCalls, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

Stop ==
    /\ runState \in RunningStates
    /\ runState' = "stopped"
    /\ agentStatus' = [a \in Agents |->
          IF agentStatus[a] \in {"idle", "active"} THEN "cancelled" ELSE agentStatus[a]]
    /\ UNCHANGED <<agentCopies, started, workflowCalls, consumed, cacheHits,
                   replayActive, everDisabled, openBatches, everOpenBatches,
                   spent, usageTracked, unreported, rejected, interrupt, stall, pending, everBusy>>

Complete ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ \A a \in Agents : agentStatus[a] /= "active"
    /\ runState' = "completed"
    /\ UNCHANGED <<agentStatus, agentCopies, started, workflowCalls, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, stall, pending, everBusy>>

FailRun ==
    /\ runState \in RunningStates
    /\ runState' = "failed"
    /\ agentStatus' = [a \in Agents |->
          IF agentStatus[a] = "active" THEN "cancelled" ELSE agentStatus[a]]
    /\ UNCHANGED <<agentCopies, started, workflowCalls, consumed, cacheHits,
                   replayActive, everDisabled, openBatches, everOpenBatches,
                   spent, usageTracked, unreported, rejected, interrupt, stall, pending, everBusy>>

\* 访客继续占用主线程：没有任何宿主回调落地时看门狗计时，到点锁存中断。
StallTick ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ stall < IdleLimit
    /\ stall' = stall + 1
    /\ interrupt' = IF stall + 1 >= IdleLimit THEN "latched" ELSE "idle"
    /\ agentStatus' = [a \in Agents |->
          IF stall + 1 >= IdleLimit /\ agentStatus[a] = "active" THEN "cancelled"
          ELSE agentStatus[a]]
    /\ UNCHANGED <<runState, agentCopies, started, workflowCalls, consumed,
                   cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected, pending, everBusy>>

\* 宿主回调落地（agent 结算 / 嵌套 workflow 收尾 / 显式让出宏任务）清零计时。
HostProgress ==
    /\ runState = "running"
    /\ interrupt = "idle"
    /\ stall > 0
    /\ stall' = 0
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started, workflowCalls,
                   consumed, cacheHits, replayActive, everDisabled, openBatches,
                   everOpenBatches, spent, usageTracked, unreported, rejected,
                   interrupt, pending, everBusy>>

Next ==
    \/ \E a \in Agents, cost \in 0..TotalBudget :
         \/ StartAgent(a, cost)
         \/ StartUnreportedAgent(a)
    \/ RejectAgent
    \/ \E a \in Agents : FinishAgent(a) \/ FailAgent(a)
    \/ StartWorkflow
    \/ \E g \in JournalGroups : OpenBatch(g) \/ CloseBatch(g)
    \/ \E i \in 1..Len(OldJournal) : Claim(i) \/ DisableOnBadEntry(i) \/ Release(i)
    \/ Mismatch
    \/ Pause \/ Resume \/ Stop \/ Complete \/ FailRun
    \/ StallTick \/ HostProgress
    \/ StutterAtTerminal

\* 中断锁存后只允许收尾：FailRun/Stop 必须先被调度才能满足活性。
ReleaseAny == \E i \in 1..Len(OldJournal) : Release(i)

Spec == Init /\ [][Next]_vars /\ WF_vars(FailRun) /\ WF_vars(Complete) /\ WF_vars(ReleaseAny)

TypeOK ==
    /\ runState \in {"running", "paused", "stopped", "completed", "failed"}
    /\ agentStatus \in [Agents -> {"idle", "active", "done", "failed", "cancelled"}]
    /\ agentCopies \in [Agents -> 0..1]
    /\ started \in 0..MaxAgents
    /\ workflowCalls \in 0..MaxWorkflowCalls
    /\ consumed \subseteq 1..Len(OldJournal)
    /\ cacheHits \in 0..Len(OldJournal)
    /\ replayActive \in BOOLEAN
    /\ everDisabled \in BOOLEAN
    /\ openBatches \subseteq JournalGroups
    /\ everOpenBatches \subseteq JournalGroups
    /\ pending \subseteq 1..Len(OldJournal)
    /\ everBusy \subseteq JournalGroups
    /\ spent \in 0..(TotalBudget * MaxAgents)
    /\ usageTracked \in BOOLEAN
    /\ unreported \in 0..3
    /\ rejected \in 0..MaxAgents
    /\ interrupt \in {"idle", "latched"}
    /\ stall \in 0..IdleLimit

\* 只有已完成的调用可能被缓存命中。
CacheHitsAreCompleted == \A i \in consumed : OldJournal[i].status = "completed"

\* 一次性命中：每个日志条目最多被认领一次。
CacheHitsBound == cacheHits = Cardinality(consumed)

\* 缓存关闭后不再打开。
ReplayDisabledSticky == everDisabled => ~replayActive

\* 被跳过（未消费）的已完成条目只能属于同批次、曾开过的批次或曾有待释放成员的批次。
NoSkipAcrossSequentialCalls ==
    \A i \in consumed :
      \A j \in 1..(i-1) :
        j \notin consumed =>
          OldJournal[j].group = OldJournal[i].group
          \/ OldJournal[j].group \in everOpenBatches
          \/ OldJournal[j].group \in everBusy

\* 待释放队列里的条目一定已经认领过，且不会重复认领。
PendingAreConsumed == pending \subseteq consumed

\* 一个运行不会给同一个代理跑出两个副本。
NoDuplicateAgentCopies == \A a \in Agents : agentCopies[a] <= 1

\* 活跃代理数永远不超过并发上限。
ConcurrencyBound == ActiveCount <= MaxConcurrency

\* agent() 与 workflow() 的运行级配额。
AgentCountBound == started <= MaxAgents
WorkflowCountBound == workflowCalls <= MaxWorkflowCalls

\* 端点上报用量时，已花用量永远不越过上限；不上报时预算指令不生效。
BudgetBound == usageTracked => spent <= TotalBudget

\* 看门狗锁存后，访客不能再启动代理或 workflow()。
NoStartAfterInterrupt ==
    interrupt = "latched" => \A a \in Agents : agentStatus[a] /= "active"

\* 看门狗在空闲窗口耗尽的那一刻必须已经锁存：不允许“到点仍不中断”的状态。
WatchdogLatchAtLimit == stall = IdleLimit => interrupt = "latched"

\* 锁存是单调的：一旦置位，任何后续状态都保持中断。
InterruptLatchedSticky == [](interrupt = "latched" => [] (interrupt = "latched"))

\* 终态不再迁移。
TerminalStable == [](Terminal => []Terminal)

\* 活性：看门狗触发后运行终将落地（否则死循环会把服务永久拖住）。
InterruptLeadsToTerminal ==
    [](runState \in RunningStates /\ interrupt = "latched" => <>Terminal)

\* 活性：一次运行中的访客要么把控制权交回宿主，要么被看门狗中断——不可能无限空转。
WatchdogEventuallyFires ==
    [](runState = "running" => <>(stall = 0 \/ interrupt = "latched" \/ Terminal))

\* 活性：待释放队列不会被卡死——运行中它终将排空（或运行落地）。
PendingDrains ==
    [](runState = "running" /\ pending /= {} => <>(pending = {} \/ Terminal))

\* 活性：没有活跃代理且中断未触发时，运行终将正常收尾。
IdleRunTerminates ==
    [](runState = "running" /\ interrupt = "idle" /\ ActiveCount = 0 => <>Terminal)

============================================================================
