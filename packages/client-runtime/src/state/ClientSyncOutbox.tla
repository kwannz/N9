------------------------------ MODULE ClientSyncOutbox ------------------------------
\* 职责：S3d 客户端同步/Outbox 线性一致性模型：双标签页认领重放与取消竞争、shell 缺口降级、延迟链接清理、乐观 pending 收敛。
\* 边界：抽象共享 storage、Atom 状态与有限退避重试，不建模真实 DOM/IndexedDB 字节、RPC 帧或时钟毫秒值。
\* 不变量：取消成功不被后续发送覆盖；未完整快照不标 live；待填链接不落盘且退出即清；pending 与订阅成对收敛。
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Commands, Tabs, MaxTransient, MaxDisconnects

ASSUME Commands /= {}
ASSUME Tabs /= {}
ASSUME MaxTransient \in Nat /\ MaxTransient >= 1
ASSUME MaxDisconnects \in Nat /\ MaxDisconnects >= 1

VARIABLES phase, cmdStatus, inFlight, retryWait, liveTabs, applied, cancelOutcome,
          disconnects, transientFails, shellStatus, shellIncomplete,
          linkStage, pendingLinks, cacheState, persistedPending,
          replyDone, pendingUpdate, subscriptionsOpen, rowState,
          cursorAdvanced, historyInvalidated, scopeClosed

vars == <<phase, cmdStatus, inFlight, retryWait, liveTabs, applied, cancelOutcome,
          disconnects, transientFails, shellStatus, shellIncomplete,
          linkStage, pendingLinks, cacheState, persistedPending,
          replyDone, pendingUpdate, subscriptionsOpen, rowState,
          cursorAdvanced, historyInvalidated, scopeClosed>>

Init ==
  /\ phase = "outbox"
  /\ cmdStatus = [c \in Commands |-> "none"]
  /\ inFlight = {}
  /\ retryWait = {}
  /\ liveTabs = Tabs
  /\ applied = {}
  /\ cancelOutcome = [c \in Commands |-> "none"]
  /\ disconnects = 0
  /\ transientFails = 0
  /\ shellStatus = "live"
  /\ shellIncomplete = FALSE
  /\ linkStage = "idle"
  /\ pendingLinks = FALSE
  /\ cacheState = "persisted"
  /\ persistedPending = FALSE
  /\ replyDone = FALSE
  /\ pendingUpdate = FALSE
  /\ subscriptionsOpen = FALSE
  /\ rowState = "old"
  /\ cursorAdvanced = FALSE
  /\ historyInvalidated = FALSE
  /\ scopeClosed = FALSE

TypeOK ==
  /\ phase \in {"outbox", "shell", "links", "lifecycle", "done"}
  /\ cmdStatus \in [Commands -> {"none", "queued", "claimed", "done"}]
  /\ inFlight \subseteq Commands
  /\ retryWait \subseteq Commands
  /\ liveTabs \subseteq Tabs
  /\ applied \subseteq Commands
  /\ cancelOutcome \in [Commands -> {"none", "onDevice", "refused"}]
  /\ disconnects \in 0..MaxDisconnects
  /\ transientFails \in 0..MaxTransient
  /\ shellStatus \in {"live", "synchronizing", "reloaded"}
  /\ shellIncomplete \in BOOLEAN
  /\ linkStage \in {"idle", "running", "succeeded", "failed", "interrupted"}
  /\ pendingLinks \in BOOLEAN
  /\ cacheState \in {"dirty", "persisted"}
  /\ persistedPending \in BOOLEAN
  /\ replyDone \in BOOLEAN
  /\ pendingUpdate \in BOOLEAN
  /\ subscriptionsOpen \in BOOLEAN
  /\ rowState \in {"old", "renamed", "accepted", "absent"}
  /\ cursorAdvanced \in BOOLEAN
  /\ historyInvalidated \in BOOLEAN
  /\ scopeClosed \in BOOLEAN

\* ==================== 共享 outbox 与双标签页 ====================

Queue(c) ==
  /\ phase = "outbox"
  /\ cmdStatus[c] = "none"
  /\ c \notin inFlight
  /\ c \notin retryWait
  /\ cmdStatus' = [x \in Commands |->
       IF x = c THEN "queued"
       ELSE IF cmdStatus[x] \in {"queued", "claimed"} THEN "done"
       ELSE cmdStatus[x]]
  /\ cancelOutcome' = [x \in Commands |-> IF x = c THEN "none" ELSE cancelOutcome[x]]
  /\ retryWait' = {}
  /\ UNCHANGED <<
    phase, inFlight, liveTabs, applied, disconnects, transientFails,
    shellStatus, shellIncomplete, linkStage, pendingLinks, cacheState, persistedPending,
    replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced, historyInvalidated,
    scopeClosed>>

Claim(c) ==
  /\ phase = "outbox"
  /\ cmdStatus[c] = "queued"
  /\ c \notin inFlight
  /\ liveTabs /= {}
  /\ cmdStatus' = [cmdStatus EXCEPT ![c] = "claimed"]
  /\ inFlight' = inFlight \cup {c}
  /\ UNCHANGED <<
    phase, retryWait, liveTabs, applied, cancelOutcome, disconnects,
    transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

SendTransient(c) ==
  /\ phase = "outbox"
  /\ cmdStatus[c] = "claimed"
  /\ c \in inFlight
  /\ liveTabs /= {}
  /\ transientFails < MaxTransient
  /\ inFlight' = inFlight \ {c}
  /\ retryWait' = retryWait \cup {c}
  /\ transientFails' = transientFails + 1
  /\ UNCHANGED <<
    phase, cmdStatus, liveTabs, applied, cancelOutcome, disconnects,
    shellStatus, shellIncomplete, linkStage, pendingLinks, cacheState, persistedPending,
    replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced, historyInvalidated,
    scopeClosed>>

RetryClaim(c) ==
  /\ phase = "outbox"
  /\ cmdStatus[c] = "claimed"
  /\ c \in retryWait
  /\ c \notin inFlight
  /\ liveTabs /= {}
  /\ retryWait' = retryWait \ {c}
  /\ inFlight' = inFlight \cup {c}
  /\ UNCHANGED <<
    phase, cmdStatus, liveTabs, applied, cancelOutcome, disconnects,
    transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

SendSuccess(c) ==
  /\ phase = "outbox"
  /\ c \in inFlight
  /\ applied' = applied \cup {c}
  /\ inFlight' = inFlight \ {c}
  /\ retryWait' = retryWait \ {c}
  /\ cmdStatus' =
       IF cmdStatus[c] = "claimed"
         THEN [cmdStatus EXCEPT ![c] = "done"]
         ELSE cmdStatus
  /\ UNCHANGED <<
    phase, liveTabs, cancelOutcome, disconnects, transientFails, shellStatus,
    shellIncomplete, linkStage, pendingLinks, cacheState, persistedPending, replyDone,
    pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced, historyInvalidated, scopeClosed>>

CancelOfflineUnclaimed(c) ==
  /\ phase = "outbox"
  /\ liveTabs /= Tabs
  /\ cmdStatus[c] = "queued"
  /\ c \notin inFlight
  /\ cancelOutcome[c] = "none"
  /\ cmdStatus' = [cmdStatus EXCEPT ![c] = "done"]
  /\ cancelOutcome' = [cancelOutcome EXCEPT ![c] = "onDevice"]
  /\ UNCHANGED <<
    phase, inFlight, retryWait, liveTabs, applied, disconnects,
    transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

CancelOfflineClaimed(c) ==
  /\ phase = "outbox"
  /\ liveTabs /= Tabs
  /\ cmdStatus[c] = "claimed"
  /\ cancelOutcome[c] = "none"
  /\ cancelOutcome' = [cancelOutcome EXCEPT ![c] = "refused"]
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    disconnects, transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks,
    cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState,
    cursorAdvanced, historyInvalidated, scopeClosed>>

CancelLive(c) ==
  /\ phase = "outbox"
  /\ liveTabs /= {}
  /\ cmdStatus[c] = "claimed"
  /\ cancelOutcome[c] = "none"
  /\ cmdStatus' = [cmdStatus EXCEPT ![c] = "done"]
  /\ inFlight' = inFlight \ {c}
  /\ retryWait' = retryWait \ {c}
  /\ cancelOutcome' = [cancelOutcome EXCEPT ![c] = "refused"]
  /\ UNCHANGED <<
    phase, liveTabs, applied, disconnects, transientFails, shellStatus,
    shellIncomplete, linkStage, pendingLinks, cacheState, persistedPending, replyDone,
    pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced, historyInvalidated, scopeClosed>>

Disconnect(t) ==
  /\ phase = "outbox"
  /\ disconnects < MaxDisconnects
  /\ t \in liveTabs
  /\ liveTabs' = liveTabs \ {t}
  /\ disconnects' = disconnects + 1
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, applied, cancelOutcome,
    transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

Reconnect(t) ==
  /\ phase = "outbox"
  /\ t \notin liveTabs
  /\ liveTabs' = liveTabs \cup {t}
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, applied, cancelOutcome,
    disconnects, transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks,
    cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState,
    cursorAdvanced, historyInvalidated, scopeClosed>>

NextPhaseOutbox ==
  /\ phase = "outbox"
  /\ \A c \in Commands : cmdStatus[c] \in {"none", "done"}
  /\ inFlight = {}
  /\ retryWait = {}
  /\ phase' = "shell"
  /\ UNCHANGED <<
    cmdStatus, inFlight, retryWait, liveTabs, applied, cancelOutcome,
    disconnects, transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks,
    cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState,
    cursorAdvanced, historyInvalidated, scopeClosed>>

MissingPatchTarget ==
  /\ phase = "shell"
  /\ shellStatus = "live"
  /\ ~shellIncomplete
  /\ shellStatus' = "synchronizing"
  /\ shellIncomplete' = TRUE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, linkStage, pendingLinks, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

ReloadShellSnapshot ==
  /\ phase = "shell"
  /\ shellStatus = "synchronizing"
  /\ shellIncomplete
  /\ shellStatus' = "reloaded"
  /\ shellIncomplete' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, linkStage, pendingLinks, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

NextPhaseShell ==
  /\ phase = "shell"
  /\ shellStatus \in {"live", "reloaded"}
  /\ ~shellIncomplete
  /\ phase' = "links"
  /\ UNCHANGED <<
    cmdStatus, inFlight, retryWait, liveTabs, applied, cancelOutcome,
    disconnects, transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks,
    cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState,
    cursorAdvanced, historyInvalidated, scopeClosed>>

StartLinkFill ==
  /\ phase = "links"
  /\ linkStage = "idle"
  /\ linkStage' = "running"
  /\ pendingLinks' = TRUE
  /\ cacheState' = "dirty"
  /\ persistedPending' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, replyDone,
    pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced, historyInvalidated, scopeClosed>>

FillLinksSucceed ==
  /\ phase = "links"
  /\ linkStage = "running"
  /\ linkStage' = "succeeded"
  /\ pendingLinks' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

FillLinksFail ==
  /\ phase = "links"
  /\ linkStage = "running"
  /\ linkStage' = "failed"
  /\ pendingLinks' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

InterruptLinkFill ==
  /\ phase = "links"
  /\ linkStage = "running"
  /\ linkStage' = "interrupted"
  /\ pendingLinks' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, cacheState,
    persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

PersistCache ==
  /\ phase = "links"
  /\ cacheState = "dirty"
  /\ ~pendingLinks
  /\ cacheState' = "persisted"
  /\ persistedPending' = pendingLinks
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, replyDone, pendingUpdate, subscriptionsOpen, rowState, cursorAdvanced,
    historyInvalidated, scopeClosed>>

NextPhaseLinks ==
  /\ phase = "links"
  /\ linkStage \in {"succeeded", "failed", "interrupted"}
  /\ ~pendingLinks
  /\ cacheState = "persisted"
  /\ phase' = "lifecycle"
  /\ UNCHANGED <<
    cmdStatus, inFlight, retryWait, liveTabs, applied, cancelOutcome,
    disconnects, transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks,
    cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState,
    cursorAdvanced, historyInvalidated, scopeClosed>>

ReplyThreadCommand ==
  /\ phase = "lifecycle"
  /\ ~replyDone
  /\ replyDone' = TRUE
  /\ pendingUpdate' = TRUE
  /\ subscriptionsOpen' = TRUE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, rowState, cursorAdvanced, historyInvalidated,
    scopeClosed>>

DeliverFilteredRow ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ pendingUpdate
  /\ rowState = "old"
  /\ rowState' = "renamed"
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen,
    cursorAdvanced, historyInvalidated, scopeClosed>>

ConvergeThreadRow ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ pendingUpdate
  /\ rowState \in {"old", "renamed"}
  /\ rowState' = "accepted"
  /\ pendingUpdate' = FALSE
  /\ subscriptionsOpen' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, replyDone, cursorAdvanced, historyInvalidated,
    scopeClosed>>

TrimThreadRowAuthoritative ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ pendingUpdate
  /\ rowState \in {"old", "renamed"}
  /\ rowState' = "absent"
  /\ pendingUpdate' = FALSE
  /\ subscriptionsOpen' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, replyDone, cursorAdvanced, historyInvalidated,
    scopeClosed>>

AdvanceCursor ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ pendingUpdate
  /\ ~cursorAdvanced
  /\ cursorAdvanced' = TRUE
  /\ pendingUpdate' = FALSE
  /\ subscriptionsOpen' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, replyDone, rowState, historyInvalidated,
    scopeClosed>>

InvalidateHistory ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ pendingUpdate
  /\ ~historyInvalidated
  /\ historyInvalidated' = TRUE
  /\ pendingUpdate' = FALSE
  /\ subscriptionsOpen' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, replyDone, rowState, cursorAdvanced,
    scopeClosed>>

CloseLifecycleScope ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ ~scopeClosed
  /\ scopeClosed' = TRUE
  /\ pendingUpdate' = FALSE
  /\ subscriptionsOpen' = FALSE
  /\ UNCHANGED <<
    phase, cmdStatus, inFlight, retryWait, liveTabs, applied,
    cancelOutcome, disconnects, transientFails, shellStatus, shellIncomplete, linkStage,
    pendingLinks, cacheState, persistedPending, replyDone, rowState, cursorAdvanced,
    historyInvalidated>>

NextPhaseLifecycle ==
  /\ phase = "lifecycle"
  /\ replyDone
  /\ ~pendingUpdate
  /\ ~subscriptionsOpen
  /\ scopeClosed
  /\ phase' = "done"
  /\ UNCHANGED <<
    cmdStatus, inFlight, retryWait, liveTabs, applied, cancelOutcome,
    disconnects, transientFails, shellStatus, shellIncomplete, linkStage, pendingLinks,
    cacheState, persistedPending, replyDone, pendingUpdate, subscriptionsOpen, rowState,
    cursorAdvanced, historyInvalidated, scopeClosed>>


Terminal ==
  /\ phase = "done"
  /\ \A c \in Commands : cmdStatus[c] \in {"none", "done"}
  /\ inFlight = {}
  /\ retryWait = {}
  /\ shellStatus \in {"live", "reloaded"}
  /\ ~shellIncomplete
  /\ linkStage \in {"succeeded", "failed", "interrupted"}
  /\ ~pendingLinks
  /\ cacheState = "persisted"
  /\ replyDone
  /\ ~pendingUpdate
  /\ ~subscriptionsOpen
  /\ scopeClosed

StutterAtTerminal == Terminal /\ UNCHANGED vars

OutboxAction ==
  \/ \E c \in Commands : Queue(c)
  \/ \E c \in Commands : Claim(c)
  \/ \E c \in Commands : SendTransient(c)
  \/ \E c \in Commands : RetryClaim(c)
  \/ \E c \in Commands : SendSuccess(c)
  \/ \E c \in Commands : CancelOfflineUnclaimed(c)
  \/ \E c \in Commands : CancelOfflineClaimed(c)
  \/ \E c \in Commands : CancelLive(c)
  \/ \E t \in Tabs : Disconnect(t)
  \/ \E t \in Tabs : Reconnect(t)

ShellAction == MissingPatchTarget \/ ReloadShellSnapshot
LinkAction == StartLinkFill \/ FillLinksSucceed \/ FillLinksFail \/
              InterruptLinkFill \/ PersistCache
LifecycleAction == ReplyThreadCommand \/ DeliverFilteredRow \/ ConvergeThreadRow \/
                   TrimThreadRowAuthoritative \/ AdvanceCursor \/
                   InvalidateHistory \/ CloseLifecycleScope
PhaseAction == NextPhaseOutbox \/ NextPhaseShell \/ NextPhaseLinks \/ NextPhaseLifecycle

Next ==
  \/ OutboxAction
  \/ ShellAction
  \/ LinkAction
  \/ LifecycleAction
  \/ PhaseAction
  \/ StutterAtTerminal

Fairness ==
  /\ WF_vars(OutboxAction)
  /\ WF_vars(ShellAction)
  /\ WF_vars(LinkAction)
  /\ WF_vars(LifecycleAction)
  /\ WF_vars(PhaseAction)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ==================== Safety ====================

NoSilentLostCancel ==
  \A c \in Commands : ~(cancelOutcome[c] = "onDevice" /\ c \in applied)

OnDeviceCancelRemoved ==
  \A c \in Commands : cancelOutcome[c] = "onDevice" => cmdStatus[c] \in {"none", "done"}

QueuedEntriesNotApplied ==
  \A c \in Commands : cmdStatus[c] = "queued" => c \notin applied

IncompleteShellNeverLive == shellIncomplete => shellStatus /= "live"

NoPersistOfPendingLinkRows == ~persistedPending

PendingLinksClearedOnExit ==
  linkStage \in {"succeeded", "failed", "interrupted"} => ~pendingLinks

NoPendingSubscriptionLeak ==
  scopeClosed => (~pendingUpdate /\ ~subscriptionsOpen)

SubscriptionsMatchPending == pendingUpdate <=> subscriptionsOpen

ConvergedClearsPending ==
  (rowState \in {"accepted", "absent"} \/ cursorAdvanced \/ historyInvalidated)
    => (~pendingUpdate /\ ~subscriptionsOpen)

Safety ==
  /\ TypeOK
  /\ NoSilentLostCancel
  /\ OnDeviceCancelRemoved
  /\ QueuedEntriesNotApplied
  /\ IncompleteShellNeverLive
  /\ NoPersistOfPendingLinkRows
  /\ PendingLinksClearedOnExit
  /\ NoPendingSubscriptionLeak
  /\ SubscriptionsMatchPending
  /\ ConvergedClearsPending

\* ==================== Liveness ====================

OutboxQueuedEventuallyClears ==
  (phase = "outbox" /\ \E c \in Commands : cmdStatus[c] \in {"queued", "claimed"})
    ~> (phase /= "outbox" \/ \A c \in Commands : cmdStatus[c] \notin {"queued", "claimed"})

ShellIncompleteEventuallyReloads ==
  (phase = "shell" /\ shellIncomplete) ~> (phase /= "shell" \/ ~shellIncomplete)

PendingLinksEventuallyClear ==
  (phase = "links" /\ pendingLinks) ~> (phase /= "links" \/ ~pendingLinks)

CacheEventuallyPersists ==
  (phase = "links" /\ cacheState = "dirty") ~> (phase /= "links" \/ cacheState = "persisted")

PendingUpdateEventuallyClears ==
  (phase = "lifecycle" /\ pendingUpdate) ~> (phase /= "lifecycle" \/ ~pendingUpdate)

SubscriptionsEventuallyClose ==
  (phase = "lifecycle" /\ subscriptionsOpen) ~> (phase /= "lifecycle" \/ ~subscriptionsOpen)

Liveness ==
  /\ OutboxQueuedEventuallyClears
  /\ ShellIncompleteEventuallyReloads
  /\ PendingLinksEventuallyClear
  /\ CacheEventuallyPersists
  /\ PendingUpdateEventuallyClears
  /\ SubscriptionsEventuallyClose

THEOREM SafetyTheorem == Spec => []Safety
THEOREM LivenessTheorem == Spec => Liveness

=============================================================================
