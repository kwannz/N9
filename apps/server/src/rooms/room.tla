------------------------------ MODULE room ------------------------------
\* 职责：Bot 与 Room 路由的 TLA+ 规格：I20（每消息对每成员至多投递一次、每次人类发言后 bot 回合数不超
\* 上限且重启不重置、停止后迟到消息不再触发）与 I7（目标模式高于作者上限时只形成提议）。
\* 边界：只建模服务端单写者路由状态，不建模线程内容、数据库事务与 provider 执行。
\* 身份：投递键 <<kind, msg, member>> 对齐 roomRouter.roomDeliveryId 的 sourceKey+target；运行见 audit/tlc/room/MCroom.cfg。
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Member,        \* 房间成员（bot 线程）
          Msg,           \* 可被路由的消息标识
          Mode,          \* 成员的运行模式秩：0 approval-required … 3 full-access
          Ceiling,       \* 每条消息携带的作者模式上限
          HandoffLimit,  \* 每次人类发言后的 bot 移交上限
          MaxMode        \* 人类消息的无限制上限

ASSUME HandoffLimit \in Nat
ASSUME MaxMode \in Nat

VARIABLES epoch,         \* 房间纪元：停止/暂停后递增，迟到消息因纪元不匹配被丢弃
          paused,        \* 房间是否暂停
          handoff,       \* 本次人类发言后的 bot 移交数
          lastHuman,     \* 最近一次人类发言，初始为 None
          log,           \* 投递日志：由 <<msg, member>> 组成的序列
          proposals      \* 因 I7 等待人类点击的提议集合

vars == <<epoch, paused, handoff, lastHuman, log, proposals>>

None == CHOOSE n : n \notin Msg

Init ==
  /\ epoch = 0
  /\ paused = FALSE
  /\ handoff = 0
  /\ lastHuman = None
  /\ log = <<>>
  /\ proposals = {}

Delivered == {log[i] : i \in 1..Len(log)}

\* 人类发言开始一轮新的路由：重置移交数，暂停中则进入新纪元并恢复。
HumanSpeak(msg) ==
  /\ msg \in Msg
  /\ lastHuman' = msg
  /\ paused' = FALSE
  /\ epoch' = IF paused THEN epoch + 1 ELSE epoch
  /\ handoff' = 0
  /\ UNCHANGED <<log, proposals>>

\* 把人类发言投递给一个成员；同一 ("human", 消息, 成员) 至多一次。
\* 暂停后不得再投递：否则 Stop 之后仍能把一条已排队的发言写进 log（I20）。
HumanDeliver(msg, member) ==
  /\ msg \in Msg
  /\ member \in Member
  /\ ~paused
  /\ lastHuman = msg
  /\ <<"human", msg, member>> \notin Delivered
  /\ log' = Append(log, <<"human", msg, member>>)
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, proposals>>

\* bot 回合：ask/tell/answer 都走这里。目标模式高于作者上限时只记提议（I7），不投递。
\* 只有真正投递才消耗一次移交额度并可能触发暂停；提议不计数，与 roomRouter.commitDelivery 一致。
BotTurn(msg, member) ==
  /\ msg \in Msg
  /\ member \in Member
  /\ ~paused
  /\ handoff < HandoffLimit
  /\ <<"bot", msg, member>> \notin Delivered
  /\ IF Ceiling[msg] >= Mode[member]
       THEN /\ log' = Append(log, <<"bot", msg, member>>)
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

\* 人类显式停止：纪元递增并使所有在途与待投的 bot 唤醒过期。
Stop ==
  /\ ~paused
  /\ paused' = TRUE
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<handoff, lastHuman, log, proposals>>

Next ==
  \/ \E msg \in Msg : HumanSpeak(msg)
  \/ \E msg \in Msg, member \in Member : HumanDeliver(msg, member)
  \/ \E msg \in Msg, member \in Member : BotTurn(msg, member)
  \/ Stop

Fairness == WF_vars(Next)

Spec == Init /\ [][Next]_vars /\ Fairness

\* I20：每条消息对每个成员至多投递一次。
AtMostOnce ==
  \A i, j \in 1..Len(log) : i # j => log[i] # log[j]

\* I20：每次人类发言后的 bot 回合数不超过上限。
BotTurnsBounded == handoff <= HandoffLimit

\* I20：停止后迟到消息不再触发任何投递。
\* 这是时序性质（[][...]_vars），TLC 里必须用 PROPERTY 检查，不能放进 INVARIANT。
NoLateDeliveryWhilePaused == [][paused => UNCHANGED log]_vars

\* I7：目标运行模式高于作者上限时只形成提议。
ProposalOnlyWhenBroader ==
  \A p \in proposals : Mode[p.member] > p.ceiling

\* I7：提议在其被接受前不得出现在投递日志中；只查 bot 键，人类同源投递不占用该身份。
ProposalNotDelivered ==
  \A p \in proposals : <<"bot", p.msg, p.member>> \notin Delivered

\* I20：重启只从表恢复 epoch / handoff / log，不重置上限；模型中的状态即全部持久状态。
RestartKeepsCounters == UNCHANGED <<epoch, handoff, log, proposals>>

I20 == AtMostOnce /\ BotTurnsBounded /\ NoLateDeliveryWhilePaused
I7 == ProposalOnlyWhenBroader /\ ProposalNotDelivered

THEOREM Safety == Spec => []I20 /\ []I7

=============================================================================
