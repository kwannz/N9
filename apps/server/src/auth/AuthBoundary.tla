------------------------------ MODULE AuthBoundary ------------------------------
\* 职责：S3a 三条安全边界的 TLA+ 抽象规格：EnvironmentAuth 锁与撤销、active steer ceiling、环境变量 URL 重定向密钥清理。
\* 边界：只建模服务端单写者状态与动作，不建模 HTTP/DPoP 密码学细节、真实 provider 进程与持久化事务。
\* 不变量：无状态 DPoP 交换不在撤销后被签发；锁互斥；超 ceiling 的 steer 不被接受；URL 重定向后不放行保留密钥。
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Ceiling,      \* 管理员 maxRuntimeMode 秩：0 approval-required … 3 full-access
          MaxRevokes,   \* “撤销所有其他会话”最多执行次数
          UrlValues     \* 保存地址与下一地址的可选值集合

ASSUME Ceiling \in 0..3
ASSUME MaxRevokes \in Nat /\ MaxRevokes >= 1
ASSUME UrlValues /= {}

Missing == 4            \* 未记录 mode 的哨兵；按 full-access 失败关闭
EffectiveMode(mode) == IF mode = Missing THEN 3 ELSE mode
ModeAbove(mode, ceiling) == EffectiveMode(mode) > ceiling

VARIABLES lockState, exchangeKind, exchangeStartRevocations, exchangeState,
          exchangeResult, issuedAtRevocations, pairingLinkAvailable,
          revocations, maxRuntimeMode, threadMode, turnStartedMode,
          steerOutcome, newTurnStarted, savedUrl, nextUrl, secretKind,
          secretPersistState

vars == <<lockState, exchangeKind, exchangeStartRevocations, exchangeState,
          exchangeResult, issuedAtRevocations, pairingLinkAvailable,
          revocations, maxRuntimeMode, threadMode, turnStartedMode,
          steerOutcome, newTurnStarted, savedUrl, nextUrl, secretKind,
          secretPersistState>>

Init ==
  /\ lockState = "free"
  /\ exchangeKind = "none"
  /\ exchangeStartRevocations = 0
  /\ exchangeState = "idle"
  /\ exchangeResult = "pending"
  /\ issuedAtRevocations = 0
  /\ pairingLinkAvailable = TRUE
  /\ revocations = 0
  /\ maxRuntimeMode = Ceiling
  /\ threadMode \in {0, 1, 2, 3, Missing}
  /\ turnStartedMode \in {0, 1, 2, 3, Missing}
  /\ steerOutcome = "pending"
  /\ newTurnStarted = FALSE
  /\ savedUrl \in UrlValues
  /\ nextUrl \in UrlValues
  /\ secretKind \in {"retained", "fresh"}
  /\ secretPersistState = "pending"

\* EnvironmentAuth：读取撤销计数后等待 connectTrustLock；交换期间一直持锁直到 CompleteExchange。
StartExchange ==
  /\ exchangeState = "idle"
  /\ exchangeStartRevocations' = revocations
  /\ exchangeKind' \in {"stateless", "dpop_pairing"}
  /\ exchangeResult' = "pending"
  /\ exchangeState' = "waiting"
  /\ UNCHANGED <<lockState, issuedAtRevocations, pairingLinkAvailable,
                  revocations, maxRuntimeMode, threadMode, turnStartedMode,
                  steerOutcome, newTurnStarted, savedUrl, nextUrl, secretKind,
                  secretPersistState>>

AcquireExchangeLock ==
  /\ exchangeState = "waiting"
  /\ lockState = "free"
  /\ exchangeState' = "holding"
  /\ lockState' = "exchange"
  /\ UNCHANGED <<exchangeKind, exchangeStartRevocations, exchangeResult,
                  issuedAtRevocations, pairingLinkAvailable, revocations,
                  maxRuntimeMode, threadMode, turnStartedMode, steerOutcome,
                  newTurnStarted, savedUrl, nextUrl, secretKind,
                  secretPersistState>>

\* 已在锁内的完成路径，不再重新获取锁（避免非重入 Semaphore 自锁）。
\* 无状态凭证（desktop-bootstrap / reusable-dev-token）在撤销计数前移后必须拒绝；
\* one-time-token 配对链接由 FinishRevokeOthers 撤销未花费链接处理。
CompleteExchange ==
  /\ exchangeState = "holding"
  /\ lockState = "exchange"
  /\ exchangeState' = "done"
  /\ lockState' = "free"
  /\ \/ /\ exchangeKind = "stateless"
        /\ revocations > exchangeStartRevocations
        /\ exchangeResult' = "refused"
        /\ issuedAtRevocations' = issuedAtRevocations
     \/ /\ exchangeKind = "stateless"
        /\ revocations <= exchangeStartRevocations
        /\ exchangeResult' = "issued"
        /\ issuedAtRevocations' = revocations
     \/ /\ exchangeKind = "dpop_pairing"
        /\ ~pairingLinkAvailable
        /\ exchangeResult' = "refused"
        /\ issuedAtRevocations' = issuedAtRevocations
     \/ /\ exchangeKind = "dpop_pairing"
        /\ pairingLinkAvailable
        /\ exchangeResult' = "issued"
        /\ issuedAtRevocations' = revocations
  /\ UNCHANGED <<exchangeKind, exchangeStartRevocations, pairingLinkAvailable,
                  revocations, maxRuntimeMode, threadMode, turnStartedMode,
                  steerOutcome, newTurnStarted, savedUrl, nextUrl, secretKind,
                  secretPersistState>>

StartRevokeOthers ==
  /\ lockState = "free"
  /\ revocations < MaxRevokes
  /\ lockState' = "revoke"
  /\ UNCHANGED <<exchangeKind, exchangeStartRevocations, exchangeState,
                  exchangeResult, issuedAtRevocations, pairingLinkAvailable,
                  revocations, maxRuntimeMode, threadMode, turnStartedMode,
                  steerOutcome, newTurnStarted, savedUrl, nextUrl, secretKind,
                  secretPersistState>>

\* 持锁撤销：计数在锁内递增，同时撤销未花费的配对链接（含 unbound）。
FinishRevokeOthers ==
  /\ lockState = "revoke"
  /\ lockState' = "free"
  /\ revocations' = revocations + 1
  /\ pairingLinkAvailable' = FALSE
  /\ UNCHANGED <<exchangeKind, exchangeStartRevocations, exchangeState,
                  exchangeResult, issuedAtRevocations, maxRuntimeMode,
                  threadMode, turnStartedMode, steerOutcome, newTurnStarted,
                  savedUrl, nextUrl, secretKind, secretPersistState>>

\* 活跃 steer：线程模式与 turn 启动模式任一超限即拒绝；缺失 mode 由 ModeAbove 失败关闭。
Steer ==
  /\ steerOutcome = "pending"
  /\ steerOutcome' =
       IF ModeAbove(threadMode, maxRuntimeMode)
          \/ ModeAbove(turnStartedMode, maxRuntimeMode)
         THEN "refused"
         ELSE "accepted"
  /\ UNCHANGED <<lockState, exchangeKind, exchangeStartRevocations,
                  exchangeState, exchangeResult, issuedAtRevocations,
                  pairingLinkAvailable, revocations, maxRuntimeMode, threadMode,
                  turnStartedMode, newTurnStarted, savedUrl, nextUrl, secretKind,
                  secretPersistState>>

LowerThreadMode ==
  /\ EffectiveMode(threadMode) > 0
  /\ threadMode' \in {m \in 0..maxRuntimeMode : m < EffectiveMode(threadMode)}
  /\ UNCHANGED <<lockState, exchangeKind, exchangeStartRevocations,
                  exchangeState, exchangeResult, issuedAtRevocations,
                  pairingLinkAvailable, revocations, maxRuntimeMode,
                  turnStartedMode, steerOutcome, newTurnStarted, savedUrl,
                  nextUrl, secretKind, secretPersistState>>

StartNewTurn ==
  /\ ~newTurnStarted
  /\ EffectiveMode(threadMode) <= maxRuntimeMode
  /\ turnStartedMode' = EffectiveMode(threadMode)
  /\ steerOutcome' = "pending"
  /\ newTurnStarted' = TRUE
  /\ UNCHANGED <<lockState, exchangeKind, exchangeStartRevocations,
                  exchangeState, exchangeResult, issuedAtRevocations,
                  pairingLinkAvailable, revocations, maxRuntimeMode, threadMode,
                  savedUrl, nextUrl, secretKind, secretPersistState>>

\* settingsSecrets：仅在 URL 目标改变且密钥为保留态时清空；新密钥或等价地址保留。
SanitizeRedirectedEnv ==
  /\ secretPersistState = "pending"
  /\ secretPersistState' =
       IF nextUrl /= savedUrl /\ secretKind = "retained"
         THEN "cleared"
         ELSE "preserved"
  /\ UNCHANGED <<lockState, exchangeKind, exchangeStartRevocations,
                  exchangeState, exchangeResult, issuedAtRevocations,
                  pairingLinkAvailable, revocations, maxRuntimeMode, threadMode,
                  turnStartedMode, steerOutcome, newTurnStarted, savedUrl,
                  nextUrl, secretKind>>

Terminal ==
  /\ exchangeState = "done"
  /\ revocations = MaxRevokes
  /\ lockState = "free"
  /\ newTurnStarted
  /\ steerOutcome /= "pending"
  /\ secretPersistState /= "pending"

StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ StartExchange
  \/ AcquireExchangeLock
  \/ CompleteExchange
  \/ StartRevokeOthers
  \/ FinishRevokeOthers
  \/ Steer
  \/ LowerThreadMode
  \/ StartNewTurn
  \/ SanitizeRedirectedEnv
  \/ StutterAtTerminal

Fairness == WF_vars(Next)
Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ lockState \in {"free", "exchange", "revoke"}
  /\ exchangeKind \in {"none", "stateless", "dpop_pairing"}
  /\ exchangeStartRevocations \in 0..MaxRevokes
  /\ exchangeState \in {"idle", "waiting", "holding", "done"}
  /\ exchangeResult \in {"pending", "issued", "refused"}
  /\ issuedAtRevocations \in 0..MaxRevokes
  /\ pairingLinkAvailable \in {TRUE, FALSE}
  /\ revocations \in 0..MaxRevokes
  /\ maxRuntimeMode \in 0..3
  /\ threadMode \in {0, 1, 2, 3, Missing}
  /\ turnStartedMode \in {0, 1, 2, 3, Missing}
  /\ steerOutcome \in {"pending", "accepted", "refused"}
  /\ newTurnStarted \in {TRUE, FALSE}
  /\ savedUrl \in UrlValues
  /\ nextUrl \in UrlValues
  /\ secretKind \in {"retained", "fresh"}
  /\ secretPersistState \in {"pending", "preserved", "cleared"}

LockMutualExclusion ==
  /\ (lockState = "exchange") <=> (exchangeState = "holding")
  /\ (lockState = "revoke") => (exchangeState /= "holding")

NoRevokedStatelessIssue ==
  (exchangeKind = "stateless" /\ exchangeResult = "issued")
    => issuedAtRevocations <= exchangeStartRevocations

NoSteerAboveCeiling ==
  (steerOutcome = "accepted") =>
    /\ ~ModeAbove(threadMode, maxRuntimeMode)
    /\ ~ModeAbove(turnStartedMode, maxRuntimeMode)

NoRetainedSecretAfterUrlRedirect ==
  (secretPersistState = "preserved" /\ nextUrl /= savedUrl) => secretKind = "fresh"

Safety ==
  /\ TypeOK
  /\ LockMutualExclusion
  /\ NoRevokedStatelessIssue
  /\ NoSteerAboveCeiling
  /\ NoRetainedSecretAfterUrlRedirect

THEOREM SafetyTheorem == Spec => []Safety

=============================================================================
