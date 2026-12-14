------------------------------ MODULE room ------------------------------
\* 职责：Bot 与 Room 路由的 TLA+ 规格：I20（每消息对每成员至多投递一次、每次人类发言后 bot 回合数不超
\* 上限且重启不重置、停止后迟到消息不再触发）与 I7（目标模式高于作者上限时只形成提议）。
\* 边界：只建模服务端单写者路由状态，不建模线程内容、数据库事务与 provider 执行。
\* 身份：投递键 <<kind, msg, member>> 对齐 roomRouter.roomDeliveryId 的 sourceKey+target；运行见 MCroom.cfg。
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Member,        \* 房间成员（bot 线程）
          Msg,           \* 可被路由的消息标识
          Mode,          \* 成员的运行模式秩：0 approval-required … 3 full-access
          Ceiling,       \* 每条消息携带的作者模式上限
          HandoffLimit,  \* 每次人类发言后的 bot 移交上限
          MaxMode        \* 人类消息的无限制上限

ASSUME HandoffLimit \in Nat
ASSUME MaxMode \in Nat

VARIABLES epoch,         \* 房间纪元：停止/暂停后递增，在途消息因纪元不匹配被丢弃
          paused,        \* 房间是否暂停
          handoff,       \* 本次人类发言后的 bot 移交数
          lastHuman,     \* 最近一次人类发言，初始为 None
          log,           \* 投递日志：由 <<kind, msg, member, msgEpoch>> 组成的序列
          proposals,     \* 因 I7 等待人类点击的提议集合
          pending        \* 在途消息集合：<<kind, msg, member, msgEpoch>>

vars == <<epoch, paused, handoff, lastHuman, log, proposals, pending>>

None == CHOOSE n \in 0..MaxMode : n \notin Msg

Init ==
  /\ epoch = 0
  /\ paused = FALSE
  /\ handoff = 0
  /\ lastHuman = None
  /\ log = <<>>
  /\ proposals = {}
  /\ pending = {}

LogKey(e) == <<e[1], e[2], e[3]>>
Delivered == {LogKey(log[i]) : i \in 1..Len(log)}

\* 暂停丢弃：只移除在途项，绝不写 log。
DropPaused(e) ==
  /\ pending' = pending \ {e}
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, proposals>>

\* 跨 epoch 迟到投递在运行态被丢弃：只移除在途项，绝不写 log。
DropStale(e) ==
  /\ pending' = pending \ {e}
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, proposals>>

\* 重复/无效投递丢弃：只移除在途项，绝不写 log。
DropInvalid(e) ==
  /\ pending' = pending \ {e}
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, proposals>>

\* 人类发言开始一轮新的路由：重置移交数，暂停中则进入新纪元并恢复。
\* 旧纪元未排空的在途项保留在 pending 中；新人类消息携带当前 epoch 追加入队，
\* 因而恢复运行后仍会实际走到跨 epoch 迟到丢弃分支。
HumanSpeak(msg) ==
  /\ msg \in Msg
  /\ LET nextEpoch == IF paused THEN epoch + 1 ELSE epoch IN
       /\ lastHuman' = msg
       /\ paused' = FALSE
       /\ epoch' = nextEpoch
       /\ handoff' = 0
       /\ pending' = pending \cup
            { <<"human", msg, member, nextEpoch>> : member \in Member }
       /\ UNCHANGED <<log, proposals>>

\* 在途人类消息到达：直接按 pending 中的具体项 e 参数化，避免 CHOOSE 遮蔽旧 epoch 项。
\* 暂停/跨纪元/重复都只丢弃；同一纪元、未暂停且尚未投递的消息才落账并产生 bot 唤醒。
HumanDeliver(e) ==
  /\ e \in pending
  /\ e[1] = "human"
  /\ e[2] \in Msg
  /\ e[3] \in Member
  /\ LET msg == e[2] IN
     IF paused
       THEN DropPaused(e)
       ELSE IF e[4] /= epoch
            THEN DropStale(e)
            ELSE IF lastHuman /= msg \/ LogKey(e) \in Delivered
                 THEN DropInvalid(e)
                 ELSE /\ pending' = (pending \ {e}) \cup {<<"bot", e[2], e[3], e[4]>>}
                      /\ log' = Append(log, e)
                      /\ UNCHANGED <<epoch, paused, handoff, lastHuman, proposals>>

\* bot 回合：在途 bot 唤醒携带 msgEpoch 到达；直接按具体项 e 参数化以区分不同 epoch。
\* 暂停/跨纪元/重复/超额都只丢弃；同一纪元且未暂停时按 I7 只记提议或真正投递并消耗额度。
BotTurn(e) ==
  /\ e \in pending
  /\ e[1] = "bot"
  /\ e[2] \in Msg
  /\ e[3] \in Member
  /\ LET msg == e[2] IN
     LET member == e[3] IN
     IF paused
       THEN DropPaused(e)
       ELSE IF e[4] /= epoch
            THEN DropStale(e)
            ELSE IF handoff >= HandoffLimit \/ LogKey(e) \in Delivered
                 THEN DropInvalid(e)
                 ELSE /\ pending' = pending \ {e}
                      /\ IF Ceiling[msg] >= Mode[member]
                           THEN /\ log' = Append(log, e)
                                /\ proposals' = proposals
                                /\ handoff' = handoff + 1
                                /\ paused' = (handoff + 1 >= HandoffLimit)
                                /\ epoch' = IF handoff + 1 >= HandoffLimit THEN epoch + 1 ELSE epoch
                           ELSE /\ log' = log
                                /\ proposals' = proposals \cup
                                     {[msg |-> msg, member |-> member, ceiling |-> Ceiling[msg]]}
                                /\ handoff' = handoff
                                /\ paused' = paused
                                /\ epoch' = epoch
                      /\ UNCHANGED lastHuman

\* 人类显式停止：纪元递增并使所有在途与待投的 bot 唤醒过期；在途项保留待丢弃。
Stop ==
  /\ ~paused
  /\ paused' = TRUE
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<handoff, lastHuman, log, proposals, pending>>

\* 终态：已停止且无在途消息需要丢弃的静默状态；允许 stutter，非终态卡死仍由死锁检测捕获。
Terminal == paused /\ pending = {}
StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ \E msg \in Msg : HumanSpeak(msg)
  \/ \E e \in pending : HumanDeliver(e)
  \/ \E e \in pending : BotTurn(e)
  \/ Stop
  \/ StutterAtTerminal

Fairness == WF_vars(Next)

Spec == Init /\ [][Next]_vars /\ Fairness

\* I20：每条消息对每个成员至多投递一次（按 <<kind, msg, member>> 身份判断）。
AtMostOnce ==
  \A i, j \in 1..Len(log) : i # j => LogKey(log[i]) # LogKey(log[j])

\* I20：每次人类发言后的 bot 回合数不超过上限。
BotTurnsBounded == handoff <= HandoffLimit

\* I20：暂停期间任何在途消息到达都不得写 log；且任何新落账消息必须携带当前纪元。
\* 在途旧消息在暂停/恢复后仍会触发投递动作并走 DropPaused / DropStale 分支，因此该性质不是空真。
NoLateDeliveryWhilePaused ==
  [][ (paused => UNCHANGED log)
      /\ (Len(log') > Len(log) =>
            \A i \in (Len(log) + 1)..Len(log') : log'[i][4] = epoch)
    ]_vars

\* I7：目标运行模式高于作者上限时只形成提议。
ProposalOnlyWhenBroader ==
  \A p \in proposals : Mode[p.member] > p.ceiling

\* I7：提议在其被接受前不得出现在投递日志中；只查 bot 键，人类同源投递不占用该身份。
ProposalNotDelivered ==
  \A p \in proposals : <<"bot", p.msg, p.member>> \notin Delivered

\* I20：重启只从表恢复 epoch / handoff / log / proposals，不重置上限；模型中的状态即全部持久状态。
RestartKeepsCounters == UNCHANGED <<epoch, handoff, log, proposals>>

I20 == AtMostOnce /\ BotTurnsBounded /\ NoLateDeliveryWhilePaused
I7 == ProposalOnlyWhenBroader /\ ProposalNotDelivered

THEOREM Safety == Spec => []I20 /\ []I7

=============================================================================
