------------------------------ MODULE SettlementCompaction ------------------------------
(*
  职责：S3c 三条并发状态机的 TLA+ 抽象规格：线程结算 sweep、后台压缩应用与空闲压缩重武装。
  边界：建模内存状态、锁保护与投影提交顺序，不建模真实 SQL、provider 进程或定时器精度。
  不变量：sweep 不永久失活；applying 不被并发 drop 删除且会话/投影原子一致；未落盘 checkpoint 必重武装；仅缓存过期门控。
*)

EXTENDS Naturals, FiniteSets

CONSTANTS Drivers, MaxDropAttempts

ASSUME Drivers /= {}
ASSUME MaxDropAttempts >= 1

VARIABLES
  sweepState, sweepFiberActive, sweepExit,
  compState, compEntryPresent, sessionSwitched, projectionWritten,
  summaryWritten, summarySource, refusedDrops,
  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry, sawCheckpointPending, driver

vars == <<
  sweepState, sweepFiberActive, sweepExit,
  compState, compEntryPresent, sessionSwitched, projectionWritten,
  summaryWritten, summarySource, refusedDrops,
  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry, sawCheckpointPending, driver
>>

Init ==
  /\ sweepState = "idle"
  /\ sweepFiberActive = FALSE
  /\ sweepExit = "none"
  /\ compState = "idle"
  /\ compEntryPresent = FALSE
  /\ sessionSwitched = FALSE
  /\ projectionWritten = FALSE
  /\ summaryWritten = FALSE
  /\ summarySource = "none"
  /\ refusedDrops = 0
  /\ idleState = "unarmed"
  /\ idleOutcome = "none"
  /\ checkpointPersisted = FALSE
  /\ hasCacheExpiry \in BOOLEAN
  /\ sawCheckpointPending = FALSE
  /\ driver \in Drivers

TypeOK ==
  /\ sweepState \in {"idle", "running", "rerun"}
  /\ sweepFiberActive \in BOOLEAN
  /\ sweepExit \in {"none", "finished", "aborted"}
  /\ compState \in {"idle", "preparing", "ready", "applying", "applied", "dropped"}
  /\ compEntryPresent \in BOOLEAN
  /\ sessionSwitched \in BOOLEAN
  /\ projectionWritten \in BOOLEAN
  /\ summaryWritten \in BOOLEAN
  /\ summarySource \in {"none", "model", "deterministic"}
  /\ refusedDrops \in 0..MaxDropAttempts
  /\ idleState \in {"unarmed", "scheduled", "checkpoint_pending", "rearmed", "compacted"}
  /\ idleOutcome \in {"none", "scheduled", "dispatched", "checkpoint_blocked", "rearmed",
                       "retry_blocked", "retry_compacted", "event_recheck",
                       "checkpoint_unblocked", "checkpoint_persisted", "cache_expiry"}
  /\ checkpointPersisted \in BOOLEAN
  /\ hasCacheExpiry \in BOOLEAN
  /\ sawCheckpointPending \in BOOLEAN
  /\ driver \in Drivers

\* --- 子机 A：ThreadSettlement sweep 槽位与 ensuring 重武装 ---
EnqueueThreadSweep ==
  /\ sweepState = "idle"
  /\ sweepState' = "running"
  /\ sweepFiberActive' = TRUE
  /\ sweepExit' = "none"
  /\ UNCHANGED <<compState, compEntryPresent, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

RequestThreadSweep ==
  /\ sweepState = "running"
  /\ sweepState' = "rerun"
  /\ UNCHANGED <<sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, idleState, idleOutcome, checkpointPersisted,
                  hasCacheExpiry, sawCheckpointPending, driver>>

FinishThreadSweep ==
  /\ sweepState = "running"
  /\ sweepState' = "idle"
  /\ sweepFiberActive' = FALSE
  /\ sweepExit' = "finished"
  /\ UNCHANGED <<compState, compEntryPresent, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

FinishRerunSweep ==
  /\ sweepState = "rerun"
  /\ sweepState' = "running"
  /\ sweepFiberActive' = TRUE
  /\ sweepExit' = "finished"
  /\ UNCHANGED <<compState, compEntryPresent, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

\* ensuring 清理：中断/异常后清空槽位；若有待处理 rerun，立即重启下一轮 sweep。
InterruptOrFailRunningSweep ==
  /\ sweepState = "running"
  /\ sweepState' = "idle"
  /\ sweepFiberActive' = FALSE
  /\ sweepExit' = "aborted"
  /\ UNCHANGED <<compState, compEntryPresent, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

InterruptOrFailRerunSweep ==
  /\ sweepState = "rerun"
  /\ sweepState' = "running"
  /\ sweepFiberActive' = TRUE
  /\ sweepExit' = "aborted"
  /\ UNCHANGED <<compState, compEntryPresent, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

\* --- 子机 B：BackgroundCompaction / ProviderTurnStart applying 锁与投影一致性 ---
StartBackgroundCompaction ==
  /\ compState = "idle"
  /\ compState' = "preparing"
  /\ compEntryPresent' = TRUE
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

FinishBackgroundCompaction ==
  /\ compState = "preparing"
  /\ compState' = "ready"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compEntryPresent, sessionSwitched,
                  projectionWritten, summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

DropBackgroundCompaction ==
  /\ compState \in {"preparing", "ready"}
  /\ compState' = "dropped"
  /\ compEntryPresent' = FALSE
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

TakeBackgroundCompaction ==
  /\ compState = "ready"
  /\ compState' = "applying"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compEntryPresent, sessionSwitched,
                  projectionWritten, summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

\* 并发 drop() 在 applying 阶段必须被拒绝并保持条目锁定。
RefuseDropWhileApplying ==
  /\ compState = "applying"
  /\ refusedDrops < MaxDropAttempts
  /\ refusedDrops' = refusedDrops + 1
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

\* 会话切换与投影提交原子一致，source 只能为 model 或 deterministic。
ApplyBackgroundCompaction ==
  /\ compState = "applying"
  /\ compEntryPresent
  /\ compState' = "applied"
  /\ compEntryPresent' = FALSE
  /\ sessionSwitched' = TRUE
  /\ projectionWritten' = TRUE
  /\ summaryWritten' = TRUE
  /\ summarySource' \in {"model", "deterministic"}
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

AbortApplyingCompaction ==
  /\ compState = "applying"
  /\ compState' = "dropped"
  /\ compEntryPresent' = FALSE
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, sessionSwitched, projectionWritten,
                  summaryWritten, summarySource, refusedDrops,
                  idleState, idleOutcome, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

\* --- 子机 C：IdleCompaction 未落盘 checkpoint 重武装与缓存过期门控 ---
StartScheduledCompaction ==
  /\ idleState = "unarmed"
  /\ hasCacheExpiry
  /\ idleState' = "scheduled"
  /\ idleOutcome' = "scheduled"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

ReportPromptCacheExpiry ==
  /\ ~hasCacheExpiry
  /\ hasCacheExpiry' = TRUE
  /\ idleOutcome' = "cache_expiry"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, idleState, checkpointPersisted,
                  sawCheckpointPending, driver>>

PersistCheckpoint ==
  /\ ~checkpointPersisted
  /\ checkpointPersisted' = TRUE
  /\ idleOutcome' = "checkpoint_persisted"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, idleState, hasCacheExpiry,
                  sawCheckpointPending, driver>>

CheckpointUnsettledRearm ==
  /\ idleState = "scheduled"
  /\ ~checkpointPersisted
  /\ idleState' = "checkpoint_pending"
  /\ idleOutcome' = "checkpoint_blocked"
  /\ sawCheckpointPending' = TRUE
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry, driver>>

DispatchIdleCompaction ==
  /\ idleState = "scheduled"
  /\ checkpointPersisted
  /\ hasCacheExpiry
  /\ idleState' = "compacted"
  /\ idleOutcome' = "dispatched"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

RearmCheckpointRetry ==
  /\ idleState = "checkpoint_pending"
  /\ ~checkpointPersisted
  /\ idleState' = "rearmed"
  /\ idleOutcome' = "rearmed"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

RetryStillBlocked ==
  /\ idleState = "rearmed"
  /\ ~checkpointPersisted
  /\ idleState' = "checkpoint_pending"
  /\ idleOutcome' = "retry_blocked"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

RetryCompacts ==
  /\ idleState = "rearmed"
  /\ checkpointPersisted
  /\ hasCacheExpiry
  /\ idleState' = "compacted"
  /\ idleOutcome' = "retry_compacted"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

EventCancelsRetry ==
  /\ idleState = "rearmed"
  /\ hasCacheExpiry
  /\ idleState' = IF checkpointPersisted THEN "compacted" ELSE "checkpoint_pending"
  /\ idleOutcome' = "event_recheck"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

CheckpointCommitUnblocks ==
  /\ idleState = "checkpoint_pending"
  /\ checkpointPersisted
  /\ hasCacheExpiry
  /\ idleState' = "compacted"
  /\ idleOutcome' = "checkpoint_unblocked"
  /\ UNCHANGED <<sweepState, sweepFiberActive, sweepExit, compState, compEntryPresent,
                  sessionSwitched, projectionWritten, summaryWritten, summarySource,
                  refusedDrops, checkpointPersisted, hasCacheExpiry,
                  sawCheckpointPending, driver>>

Terminal ==
  /\ sweepState = "idle"
  /\ ~sweepFiberActive
  /\ compState \in {"applied", "dropped"}
  /\ ~compEntryPresent
  /\ ((idleState = "compacted") \/ (idleState = "unarmed" /\ ~hasCacheExpiry))

StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ EnqueueThreadSweep
  \/ RequestThreadSweep
  \/ FinishThreadSweep
  \/ FinishRerunSweep
  \/ InterruptOrFailRunningSweep
  \/ InterruptOrFailRerunSweep
  \/ StartBackgroundCompaction
  \/ FinishBackgroundCompaction
  \/ DropBackgroundCompaction
  \/ TakeBackgroundCompaction
  \/ RefuseDropWhileApplying
  \/ ApplyBackgroundCompaction
  \/ AbortApplyingCompaction
  \/ StartScheduledCompaction
  \/ ReportPromptCacheExpiry
  \/ PersistCheckpoint
  \/ CheckpointUnsettledRearm
  \/ DispatchIdleCompaction
  \/ RearmCheckpointRetry
  \/ RetryStillBlocked
  \/ RetryCompacts
  \/ EventCancelsRetry
  \/ CheckpointCommitUnblocks
  \/ StutterAtTerminal

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* --- 关键不变量 ---
NoPermanentSweepStall ==
  /\ sweepState = "rerun" => sweepFiberActive
  /\ sweepState = "running" => sweepFiberActive
  /\ sweepState = "idle" => ~sweepFiberActive

NoSplitBrainCompaction ==
  /\ compState = "applying" => compEntryPresent
  /\ compState \in {"preparing", "ready", "applying"} => compEntryPresent
  /\ sessionSwitched =>
       /\ projectionWritten
       /\ summaryWritten
       /\ summarySource \in {"model", "deterministic"}
       /\ compState = "applied"
  /\ compState = "applied" =>
       /\ sessionSwitched
       /\ projectionWritten
       /\ summaryWritten
       /\ summarySource \in {"model", "deterministic"}
       /\ ~compEntryPresent
  /\ compState \in {"idle", "preparing", "ready", "applying", "dropped"} =>
       /\ ~sessionSwitched
       /\ ~projectionWritten
       /\ ~summaryWritten
       /\ summarySource = "none"
  /\ compState \in {"idle", "dropped"} => ~compEntryPresent

NoDroppedIdleRearm ==
  (sawCheckpointPending /\ ~checkpointPersisted) =>
    (idleState = "checkpoint_pending" \/ idleState = "rearmed")

NoCompactionWithoutCacheExpiry ==
  idleState = "compacted" => hasCacheExpiry

Safety ==
  /\ TypeOK
  /\ NoPermanentSweepStall
  /\ NoSplitBrainCompaction
  /\ NoDroppedIdleRearm
  /\ NoCompactionWithoutCacheExpiry

THEOREM SafetyTheorem == Spec => []Safety
=============================================================================
