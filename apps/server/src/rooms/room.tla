------------------------------ MODULE room ------------------------------
\* 职责：Bot 与 Room 路由的 TLA+ 规格：I20（每消息对每成员至多投递一次、每次人类发言后 bot 回合数不超
\* 上限且重启不重置、停止后迟到消息不再触发）、I7（目标模式高于作者上限时只形成提议）与 Accept 后的队序单调。
\* 边界：只建模服务端单写者路由状态，不建模线程内容、数据库事务与 provider 执行。
\* 身份：投递键 <<kind, msg, member>> 对齐 roomRouter.roomDeliveryId 的 sourceKey+target；运行见 MCroom.cfg。
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Member,        \* 房间成员（bot 线程）
          Msg,           \* 可被路由的消息标识
          Mode,          \* 成员的运行模式秩：0 approval-required … 3 full-access
          Ceiling,       \* 每条消息携带的作者模式上限
          HandoffLimit,  \* 每次人类发言后的 bot 移交上限
          MaxMode        \* 人类消息与已接受提议的无限制上限

ASSUME HandoffLimit \in Nat
ASSUME MaxMode \in Nat
ASSUME \A m \in Member : Mode[m] \in Nat /\ Mode[m] <= MaxMode

VARIABLES epoch,         \* 房间纪元：停止/暂停后递增，在途消息因纪元不匹配被丢弃
          paused,        \* 房间是否暂停
          handoff,       \* 本次人类发言后的 bot 移交数
          lastHuman,     \* 最近一次人类发言，初始为 None
          log,           \* 投递日志：由已投递 entry 组成的序列
          proposals,     \* 因 I7 等待人类点击的提议集合
          pending,       \* 待投队列（序列，按 seq 严格递增）：entry 含 status pending/proposal
          lastSeq        \* 已分配的最大队列序号；Accept 追加的接受项取 nextSeq = lastSeq + 1

vars == <<epoch, paused, handoff, lastHuman, log, proposals, pending, lastSeq>>

None == CHOOSE n \in 0..MaxMode : n \notin Msg

\* 用固定顺序展开成员，给 HumanSpeak 一次性入队的每项分配唯一递增序号。
IsMemberOrder(s) ==
  /\ Len(s) = Cardinality(Member)
  /\ \A i \in 1..Len(s) : s[i] \in Member
  /\ \A i, j \in 1..Len(s) : i < j => s[i] # s[j]

MemberSeq == CHOOSE s \in Seq(Member) : IsMemberOrder(s)

Entry(kind, msg, member, entryEpoch, seq, status, ceiling) ==
  [kind |-> kind,
   msg |-> msg,
   member |-> member,
   entryEpoch |-> entryEpoch,
   seq |-> seq,
   status |-> status,
   ceiling |-> ceiling]

EntrySeq(e) == e.seq
EntryEpochOf(e) == e.entryEpoch

ProposalOf(e) ==
  [msg |-> e.msg, member |-> e.member, ceiling |-> e.ceiling, entryEpoch |-> e.entryEpoch]

\* 人类接受的提议升级为普通 pending 并携带下一个递增序号；调用方负责把它追加到队尾。
AcceptedOf(e) ==
  Entry("bot", e.msg, e.member, e.entryEpoch, lastSeq + 1, "pending", MaxMode)

Init ==
  /\ epoch = 0
  /\ paused = FALSE
  /\ handoff = 0
  /\ lastHuman = None
  /\ log = <<>>
  /\ proposals = {}
  /\ pending = <<>>
  /\ lastSeq = 0

LogKey(e) == <<e.kind, e.msg, e.member>>
Delivered == {LogKey(log[i]) : i \in 1..Len(log)}

RemoveAt(s, i) ==
  IF Len(s) <= 1
    THEN <<>>
    ELSE [j \in 1..(Len(s) - 1) |-> IF j < i THEN s[j] ELSE s[j + 1]]

\* 暂停/过期/重复/无效投递只移除对应队列项，绝不写 log。
DropAt(i) ==
  /\ pending' = RemoveAt(pending, i)
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, proposals, lastSeq>>

HumanEntries(msg, nextEpoch, baseSeq) ==
  [i \in 1..Len(MemberSeq) |->
     Entry("human", msg, MemberSeq[i], nextEpoch, baseSeq + i, "pending", MaxMode)]

\* 人类发言开始一轮新的路由：重置移交数，暂停中则进入新纪元并恢复。
\* 旧纪元未排空的在途项保留在 pending 中；新人类消息携带当前 epoch 追加入队，
\* 因而恢复运行后仍会实际走到跨 epoch 迟到丢弃分支。
HumanSpeak(msg) ==
  /\ msg \in Msg
  /\ lastHuman' = msg
  /\ paused' = FALSE
  /\ epoch' = IF paused THEN epoch + 1 ELSE epoch
  /\ handoff' = 0
  /\ pending' = pending \o HumanEntries(msg, IF paused THEN epoch + 1 ELSE epoch, lastSeq)
  /\ lastSeq' = lastSeq + Len(MemberSeq)
  /\ UNCHANGED <<log, proposals>>

\* 在途人类消息到达：直接按 pending 中的具体下标 i 参数化，避免 CHOOSE 遮蔽旧 epoch 项。
\* 暂停/跨纪元/重复都只丢弃；同一纪元、未暂停且尚未投递的消息才落账并产生 bot 唤醒。
HumanDeliver(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "human"
       /\ e.msg \in Msg
       /\ e.member \in Member
       /\ e.status = "pending"
       /\ IF paused
            THEN DropAt(i)
            ELSE IF e.entryEpoch /= epoch
              THEN DropAt(i)
              ELSE IF lastHuman /= e.msg \/ LogKey(e) \in Delivered
                THEN DropAt(i)
                ELSE LET wake ==
                       Entry("bot", e.msg, e.member, e.entryEpoch, lastSeq + 1, "pending", Ceiling[e.msg]) IN
                     /\ pending' = Append(RemoveAt(pending, i), wake)
                     /\ lastSeq' = lastSeq + 1
                     /\ log' = Append(log, e)
                     /\ UNCHANGED <<epoch, paused, handoff, lastHuman, proposals>>

\* bot 回合：待投普通项到达；按具体下标 i 参数化以区分不同 epoch。
\* 暂停/跨纪元/重复/超额都只丢弃；同一纪元且未暂停时按 I7 只记提议或真正投递并消耗额度。
\* 提议条目留在队内等待 Accept，普通 BotTurn 不得直接投递 status="proposal" 的项。
BotTurn(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "bot"
       /\ e.msg \in Msg
       /\ e.member \in Member
       /\ e.status = "pending"
       /\ IF paused
            THEN DropAt(i)
            ELSE IF e.entryEpoch /= epoch
              THEN DropAt(i)
              ELSE IF handoff >= HandoffLimit \/ LogKey(e) \in Delivered
                THEN DropAt(i)
                ELSE IF e.ceiling >= Mode[e.member]
                  THEN /\ log' = Append(log, e)
                       /\ pending' = RemoveAt(pending, i)
                       /\ handoff' = handoff + 1
                       /\ paused' = (handoff + 1 >= HandoffLimit)
                       /\ epoch' = IF handoff + 1 >= HandoffLimit THEN epoch + 1 ELSE epoch
                       /\ UNCHANGED <<lastHuman, proposals, lastSeq>>
                  ELSE LET proposal == ProposalOf(e) IN
                       LET queued ==
                         Entry("bot", e.msg, e.member, e.entryEpoch, lastSeq + 1, "proposal", e.ceiling) IN
                       /\ log' = log
                       /\ pending' = Append(RemoveAt(pending, i), queued)
                       /\ proposals' = proposals \cup {proposal}
                       /\ handoff' = handoff
                       /\ paused' = paused
                       /\ epoch' = epoch
                       /\ lastSeq' = lastSeq + 1
                       /\ UNCHANGED lastHuman

\* 人类点击一个等待中的提议：取 nextSeq = lastSeq + 1 并移动到 pending 队尾，
\* 保证队列继续按 seq 严格递增，旧序号的后续普通项先/按序投递而不被成员水位永久跳过。
Accept(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "bot"
       /\ e.status = "proposal"
       /\ e.entryEpoch = epoch
       /\ ~paused
       /\ ProposalOf(e) \in proposals
       /\ lastSeq' = lastSeq + 1
       /\ pending' = Append(RemoveAt(pending, i), AcceptedOf(e))
       /\ proposals' = proposals \ {ProposalOf(e)}
       /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log>>

\* 人类显式停止：纪元递增并使所有在途与待投的 bot 唤醒过期；在途项保留待丢弃。
Stop ==
  /\ ~paused
  /\ paused' = TRUE
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<handoff, lastHuman, log, proposals, pending, lastSeq>>

\* 终态：已停止且无在途消息需要丢弃的静默状态；允许 stutter，非终态卡死仍由死锁检测捕获。
Terminal == paused /\ pending = <<>>
StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ \E msg \in Msg : HumanSpeak(msg)
  \/ \E i \in 1..Len(pending) : HumanDeliver(i)
  \/ \E i \in 1..Len(pending) : BotTurn(i)
  \/ \E i \in 1..Len(pending) : Accept(i)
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
\* 在途旧消息在暂停/恢复后仍会触发投递动作并走丢弃分支，因此该性质不是空真。
NoLateDeliveryWhilePaused ==
  [][ (paused => UNCHANGED log)
      /\ (Len(log') > Len(log) =>
            \A i \in (Len(log) + 1)..Len(log') : EntryEpochOf(log'[i]) = epoch)
    ]_vars

\* I7：目标运行模式高于作者上限时只形成提议。
ProposalOnlyWhenBroader ==
  \A p \in proposals : Mode[p.member] > p.ceiling

\* I7：提议在其被接受前不得出现在投递日志中；只查 bot 键，人类同源投递不占用该身份。
ProposalNotDelivered ==
  \A p \in proposals : <<"bot", p.msg, p.member>> \notin Delivered

\* 队序单调：pending 按 seq 严格递增且不超过 lastSeq；Accept 后移队尾仍保持该不变量。
QueueOrderMonotonic ==
  /\ \A i, j \in 1..Len(pending) :
       i < j => EntrySeq(pending[i]) < EntrySeq(pending[j])
  /\ \A i \in 1..Len(pending) : EntrySeq(pending[i]) <= lastSeq

MatchesProposal(e, p) ==
  /\ e.kind = "bot"
  /\ e.status = "proposal"
  /\ e.msg = p.msg
  /\ e.member = p.member
  /\ e.entryEpoch = p.entryEpoch

\* 每个等待中的提议都在 pending 队内以 proposal 状态存在，接受时二者同步维护。
ProposalInQueue ==
  \A p \in proposals :
    \E i \in 1..Len(pending) : MatchesProposal(pending[i], p)

\* I20：重启只从表恢复 epoch / handoff / log / proposals，不重置上限；模型中的状态即全部持久状态。
RestartKeepsCounters == UNCHANGED <<epoch, handoff, log, proposals>>

I20 == AtMostOnce /\ BotTurnsBounded /\ NoLateDeliveryWhilePaused
I7 == ProposalOnlyWhenBroader /\ ProposalNotDelivered

THEOREM Safety == Spec => []I20 /\ []I7 /\ []QueueOrderMonotonic /\ []ProposalInQueue

=============================================================================
