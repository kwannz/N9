------------------------------ MODULE EventSinkOutbox ------------------------------
(*
  职责：事件写入/提交/发布、租约隔离、starting run 有界重试与 outbox 崩溃恢复的形式化模型。
  边界：抽象 EventSink/EffectWorker/EffectOutbox 的关键状态机，不建模真实 SQL 与业务载荷。
  不变量：发布必先提交；回滚绝不发布；slot 租约唯一且结算受围栏保护；僵尸 run 有界终结；恢复原子。
*)

EXTENDS Naturals, FiniteSets

CONSTANTS Events, Slots, MaxStartingRunAttempts

None == "none"
Owner(s) == s

VARIABLES
  txnEvent, committed, published, rolledBack,
  rowStatus, holder, leaseOwner, settledBy,
  runStatus, startAttempts, effectStatus, terminalized,
  boundStatus, safeStatus, crashed, recovered

vars == <<
  txnEvent, committed, published, rolledBack,
  rowStatus, holder, leaseOwner, settledBy,
  runStatus, startAttempts, effectStatus, terminalized,
  boundStatus, safeStatus, crashed, recovered
>>

Init ==
  /\ txnEvent = None
  /\ committed = {}
  /\ published = {}
  /\ rolledBack = {}
  /\ rowStatus = "pending"
  /\ holder = None
  /\ leaseOwner = None
  /\ settledBy = None
  /\ runStatus = "starting"
  /\ startAttempts = 0
  /\ effectStatus = "pending"
  /\ terminalized = FALSE
  /\ boundStatus = "running"
  /\ safeStatus = "running"
  /\ crashed = FALSE
  /\ recovered = FALSE

TypeOK ==
  /\ txnEvent \in Events \cup {None}
  /\ committed \subseteq Events
  /\ published \subseteq Events
  /\ rolledBack \subseteq Events
  /\ rowStatus \in {"pending", "running", "succeeded"}
  /\ holder \in Slots \cup {None}
  /\ leaseOwner \in Slots \cup {None}
  /\ settledBy \in Slots \cup {None}
  /\ runStatus \in {"starting", "failed", "succeeded"}
  /\ startAttempts \in 0..MaxStartingRunAttempts
  /\ effectStatus \in {"pending", "succeeded", "failed"}
  /\ terminalized \in BOOLEAN
  /\ boundStatus \in {"running", "cancelled"}
  /\ safeStatus \in {"running", "pending"}
  /\ crashed \in BOOLEAN
  /\ recovered \in BOOLEAN

\* --- Commit / Publish linearizability ---
TxnWrite(e) ==
  /\ txnEvent = None
  /\ e \in Events
  /\ e \notin committed
  /\ e \notin rolledBack
  /\ e \notin published
  /\ txnEvent' = e
  /\ UNCHANGED <<committed, published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, crashed, recovered>>

TxnCommit ==
  /\ txnEvent /= None
  /\ committed' = committed \cup {txnEvent}
  /\ txnEvent' = None
  /\ UNCHANGED <<published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, crashed, recovered>>

TxnRollback ==
  /\ txnEvent /= None
  /\ rolledBack' = rolledBack \cup {txnEvent}
  /\ txnEvent' = None
  /\ UNCHANGED <<committed, published,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, crashed, recovered>>

Publish(e) ==
  /\ e \in committed \ published
  /\ published' = published \cup {e}
  /\ UNCHANGED <<txnEvent, committed, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, crashed, recovered>>

PublishedCommitted == published \subseteq committed
PublishedNotRolledBack == published \cap rolledBack = {}

\* --- Multi-slot lease isolation and fencing ---
Claim(s) ==
  /\ s \in Slots
  /\ rowStatus = "pending"
  /\ rowStatus' = "running"
  /\ holder' = s
  /\ leaseOwner' = Owner(s)
  /\ settledBy' = None
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, crashed, recovered>>

Settle(s) ==
  /\ s \in Slots
  /\ rowStatus = "running"
  /\ leaseOwner = Owner(s)
  /\ rowStatus' = "succeeded"
  /\ settledBy' = s
  /\ leaseOwner' = None
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  holder,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, crashed, recovered>>

LeaseOwnersUnique == \A s1, s2 \in Slots : Owner(s1) = Owner(s2) => s1 = s2
LeaseFence == rowStatus = "running" => leaseOwner = Owner(holder)
FencedSettlement == rowStatus = "succeeded" => settledBy = holder

\* --- Bounded retry for ownsStartingRun and zombie run terminalization ---
StartAttemptSuccess ==
  /\ runStatus = "starting"
  /\ startAttempts < MaxStartingRunAttempts
  /\ startAttempts' = startAttempts + 1
  /\ runStatus' = "succeeded"
  /\ effectStatus' = "succeeded"
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  terminalized, boundStatus, safeStatus, crashed, recovered>>

StartAttemptFail ==
  /\ runStatus = "starting"
  /\ startAttempts + 1 < MaxStartingRunAttempts
  /\ startAttempts' = startAttempts + 1
  /\ effectStatus' = "pending"
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, terminalized, boundStatus, safeStatus, crashed, recovered>>

ExhaustStart ==
  /\ runStatus = "starting"
  /\ startAttempts + 1 = MaxStartingRunAttempts
  /\ startAttempts' = startAttempts + 1
  /\ runStatus' = "failed"
  /\ effectStatus' = "failed"
  /\ terminalized' = TRUE
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  boundStatus, safeStatus, crashed, recovered>>

BoundedStartAttempts == startAttempts <= MaxStartingRunAttempts
NoZombieWhenEffectSettled == effectStatus \in {"succeeded", "failed"} => runStatus /= "starting"
TerminalizedZombieFailed == terminalized => runStatus = "failed"

\* --- Transactional outbox crash recovery ---
ProcessCrash ==
  /\ ~crashed
  /\ ~recovered
  /\ crashed' = TRUE
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, startAttempts, effectStatus, terminalized,
                  boundStatus, safeStatus, recovered>>

ReconcileAfterProcessLoss ==
  /\ crashed
  /\ ~recovered
  /\ boundStatus = "running"
  /\ safeStatus = "running"
  /\ boundStatus' = "cancelled"
  /\ safeStatus' = "pending"
  /\ recovered' = TRUE
  /\ UNCHANGED <<txnEvent, committed, published, rolledBack,
                  rowStatus, holder, leaseOwner, settledBy,
                  runStatus, startAttempts, effectStatus, terminalized,
                  crashed>>

NoPartialRecovery == (boundStatus = "cancelled") <=> (safeStatus = "pending")

\* --- Terminality and liveness ---
Terminal ==
  /\ txnEvent = None
  /\ \A e \in Events : (e \in rolledBack) \/ (e \in committed /\ e \in published)
  /\ rowStatus = "succeeded"
  /\ runStatus /= "starting"
  /\ recovered

StutterAtTerminal == Terminal /\ UNCHANGED vars

StartAction == StartAttemptSuccess \/ StartAttemptFail \/ ExhaustStart
CommitAction == TxnCommit \/ TxnRollback
PublishAction == \E e \in Events : Publish(e)

Next ==
  \/ \E e \in Events : TxnWrite(e)
  \/ TxnCommit
  \/ TxnRollback
  \/ PublishAction
  \/ \E s \in Slots : Claim(s)
  \/ \E s \in Slots : Settle(s)
  \/ StartAttemptSuccess
  \/ StartAttemptFail
  \/ ExhaustStart
  \/ ProcessCrash
  \/ ReconcileAfterProcessLoss
  \/ StutterAtTerminal

Spec ==
  Init
  /\ [][Next]_vars
  /\ WF_vars(StartAction)
  /\ WF_vars(ReconcileAfterProcessLoss)
  /\ WF_vars(CommitAction)
  /\ WF_vars(PublishAction)

StartingRunSettles == (runStatus = "starting") ~> (runStatus /= "starting")
CrashedOutboxEventuallyRecovers == crashed ~> recovered
CommittedEventsEventuallyPublish == (committed \ published /= {}) ~> (committed \ published = {})

=============================================================================
