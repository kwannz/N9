------------------------------ MODULE room ------------------------------
\* 职责：Bot 与 Room 路由的 TLA+ 规格：I20（至多投递一次、移交上限、暂停后不迟到投递）、I7（跨权提议）、
\* 成员 watermark、原地 demoteToProposal、Accept 移到队尾与过期提议回收；
\* 服务端投递（心跳、提问提醒、提问过期）建模为 system 项：只进运行中的房间、不叠加、不计移交。
\* 边界：只建模服务端单写者路由状态，不建模线程内容、数据库事务与 provider 执行。
\* 不变量：队序按 seq 严格递增、提议仍在队中、无待投项低于成员水位、每次真正投递更新水位且日志按人类前缀有序。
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
ASSUME \A msg \in Msg : Ceiling[msg] \in Nat

VARIABLES epoch,         \* 房间纪元：停止/暂停后递增，在途消息因纪元不匹配被丢弃
          paused,        \* 房间是否暂停
          handoff,       \* 本次人类发言后的 bot 移交数
          lastHuman,     \* 最近一次人类发言，初始为 None
          log,           \* 投递日志：由已投递 entry 组成的序列
          proposals,     \* 因 I7 等待人类点击的提议集合
          pending,       \* 待投队列（序列，按 seq 严格递增）：entry 含 status pending/proposal
          lastSeq,       \* 已分配的最大队列序号；Accept 追加的接受项取 nextSeq = lastSeq + 1
          watermark      \* 每个成员已成功投递的最高队列 seq

vars == <<epoch, paused, handoff, lastHuman, log, proposals, pending, lastSeq, watermark>>

None == CHOOSE n \in 0..MaxMode : n \notin Msg

\* 用有限函数挑选成员的固定编号顺序，再由编号构造序列，给 HumanSpeak 入队项分配递增序号。
MemberIndex ==
  CHOOSE f \in [Member -> 1..Cardinality(Member)] :
    \A m, n \in Member : f[m] = f[n] => m = n

MemberSeq ==
  [i \in 1..Cardinality(Member) |->
     CHOOSE m \in Member : MemberIndex[m] = i]

Entry(kind, msg, member, entryEpoch, seq, status, ceiling) ==
  [kind |-> kind,
   msg |-> msg,
   member |-> member,
   entryEpoch |-> entryEpoch,
   seq |-> seq,
   status |-> status,
   ceiling |-> ceiling]

EntryType ==
  [kind : {"human", "bot", "system"},
   msg : Msg,
   member : Member,
   entryEpoch : Nat,
   seq : Nat,
   status : {"pending", "proposal"},
   ceiling : Nat]

ProposalType ==
  [msg : Msg,
   member : Member,
   ceiling : Nat,
   entryEpoch : Nat]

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
  /\ watermark = [m \in Member |-> 0]

LogKey(e) == <<e.kind, e.msg, e.member>>
Delivered == {LogKey(log[i]) : i \in 1..Len(log)}

RemoveAt(s, i) ==
  IF Len(s) <= 1
    THEN <<>>
    ELSE [j \in 1..(Len(s) - 1) |-> IF j < i THEN s[j] ELSE s[j + 1]]

\* 暂停/过期/重复/无效投递只移除对应队列项，绝不写 log 或推进 watermark。
DropAt(i) ==
  /\ pending' = RemoveAt(pending, i)
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, proposals, lastSeq, watermark>>

\* router.nextPendingForMember 的队首规则：同成员当前纪元更早没有待投普通项。
IsOldestPendingForMember(i) ==
  /\ i \in 1..Len(pending)
  /\ ~\E j \in 1..(i - 1) :
       /\ pending[j].member = pending[i].member
       /\ pending[j].status = "pending"
       /\ pending[j].entryEpoch = epoch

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
  /\ UNCHANGED <<log, proposals, watermark>>

\* 在途人类消息到达：直接按 pending 中的具体下标 i 参数化，避免 CHOOSE 遮蔽旧 epoch 项。
\* 暂停/跨纪元/水位已覆盖/重复都只丢弃；其余要求是最老待投项且水位落后才落账并产生 bot 唤醒。
HumanDeliver(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "human"
       /\ e.msg \in Msg
       /\ e.member \in Member
       /\ e.status = "pending"
       /\ IF paused \/ e.entryEpoch /= epoch \/ watermark[e.member] >= e.seq
            THEN DropAt(i)
            ELSE IF lastHuman /= e.msg \/ LogKey(e) \in Delivered
              THEN DropAt(i)
              ELSE /\ IsOldestPendingForMember(i)
                   /\ watermark[e.member] < e.seq
                   /\ lastHuman = e.msg
                   /\ LogKey(e) \notin Delivered
                   /\ LET wake ==
                        Entry("bot", e.msg, e.member, e.entryEpoch, lastSeq + 1, "pending", Ceiling[e.msg]) IN
                      /\ pending' = Append(RemoveAt(pending, i), wake)
                      /\ lastSeq' = lastSeq + 1
                      /\ log' = Append(log, e)
                      /\ watermark' =
                           [watermark EXCEPT ![e.member] = IF e.seq > @ THEN e.seq ELSE @]
                      /\ UNCHANGED <<epoch, paused, handoff, lastHuman, proposals>>

\* bot 回合：待投普通项到达；按具体下标 i 参数化以区分不同 epoch。
\* 暂停/跨纪元/水位已覆盖/重复/超额都只丢弃；有效路径必须是最老待投项且水位落后。
\* 目标模式更高时原地降级为 proposal（不改 seq、不移队尾），接受由 Accept 单独建模。
BotTurn(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "bot"
       /\ e.msg \in Msg
       /\ e.member \in Member
       /\ e.status = "pending"
       /\ IF paused \/ e.entryEpoch /= epoch \/ watermark[e.member] >= e.seq
            THEN DropAt(i)
            ELSE IF handoff >= HandoffLimit \/ LogKey(e) \in Delivered
              THEN DropAt(i)
              ELSE IF e.ceiling < Mode[e.member]
                THEN /\ IsOldestPendingForMember(i)
                     /\ watermark[e.member] < e.seq
                     /\ pending' = [pending EXCEPT ![i] = [e EXCEPT !.status = "proposal"]]
                     /\ proposals' = proposals \cup {ProposalOf(e)}
                     /\ log' = log
                     /\ handoff' = handoff
                     /\ paused' = paused
                     /\ epoch' = epoch
                     /\ UNCHANGED <<lastHuman, lastSeq, watermark>>
                ELSE /\ IsOldestPendingForMember(i)
                     /\ watermark[e.member] < e.seq
                     /\ log' = Append(log, e)
                     /\ pending' = RemoveAt(pending, i)
                     /\ watermark' =
                          [watermark EXCEPT ![e.member] = IF e.seq > @ THEN e.seq ELSE @]
                     /\ handoff' = handoff + 1
                     /\ paused' = (handoff + 1 >= HandoffLimit)
                     /\ epoch' = IF handoff + 1 >= HandoffLimit THEN epoch + 1 ELSE epoch
                     /\ UNCHANGED <<lastHuman, proposals, lastSeq>>

\* 人类点击一个等待中的提议：取 nextSeq = lastSeq + 1 并移动到 pending 队尾，
\* 保持队列按 seq 严格递增；DemoteToProposal 原地降级后由这里真正触发队尾重排。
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
       /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, watermark>>

\* 暂停或跨纪元后回收队内过期提议，同时从 proposals 集合移除，保证暂停房间最终排空到 Terminal。
DropProposal(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "bot"
       /\ e.status = "proposal"
       /\ (paused \/ e.entryEpoch /= epoch)
       /\ pending' = RemoveAt(pending, i)
       /\ proposals' = proposals \ {ProposalOf(e)}
       /\ handoff' = handoff
       /\ UNCHANGED <<epoch, paused, log, lastHuman, lastSeq, watermark>>

\* 心跳/提醒/过期由调度器入队：只在运行中，且目标成员没有任何待投项时才入队（不叠加、不补发）。
SystemEnqueue(msg, m) ==
  /\ ~paused
  /\ ~\E j \in 1..Len(pending) : pending[j].member = m
  /\ pending' = Append(pending, Entry("system", msg, m, epoch, lastSeq + 1, "pending", MaxMode))
  /\ lastSeq' = lastSeq + 1
  /\ UNCHANGED <<epoch, paused, handoff, lastHuman, log, proposals, watermark>>

\* system 项到达：丢弃规则同人类项；有效投递只落账、推进水位，不改移交数，也不唤醒其他成员。
SystemDeliver(i) ==
  /\ i \in 1..Len(pending)
  /\ LET e == pending[i] IN
       /\ e.kind = "system"
       /\ e.status = "pending"
       /\ IF paused \/ e.entryEpoch /= epoch \/ watermark[e.member] >= e.seq \/ LogKey(e) \in Delivered
            THEN DropAt(i)
            ELSE /\ IsOldestPendingForMember(i)
                 /\ log' = Append(log, e)
                 /\ pending' = RemoveAt(pending, i)
                 /\ watermark' = [watermark EXCEPT ![e.member] = e.seq]
                 /\ UNCHANGED <<epoch, paused, handoff, lastHuman, proposals, lastSeq>>

\* 人类显式停止：纪元递增并使所有在途与待投的 bot 唤醒过期；在途项保留待丢弃。
Stop ==
  /\ ~paused
  /\ paused' = TRUE
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<handoff, lastHuman, log, proposals, pending, lastSeq, watermark>>

\* 终态：已停止且无在途消息需要丢弃的静默状态；允许 stutter，非终态卡死仍由死锁检测捕获。
Terminal == paused /\ pending = <<>>
StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ \E msg \in Msg : HumanSpeak(msg)
  \/ \E i \in 1..Len(pending) : HumanDeliver(i)
  \/ \E i \in 1..Len(pending) : BotTurn(i)
  \/ \E i \in 1..Len(pending) : Accept(i)
  \/ \E i \in 1..Len(pending) : DropProposal(i)
  \/ \E msg \in Msg, m \in Member : SystemEnqueue(msg, m)
  \/ \E i \in 1..Len(pending) : SystemDeliver(i)
  \/ Stop
  \/ StutterAtTerminal

Fairness == WF_vars(Next)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ epoch \in Nat
  /\ paused \in BOOLEAN
  /\ handoff \in Nat
  /\ lastHuman \in Msg \cup {None}
  /\ log \in Seq(EntryType)
  /\ proposals \in SUBSET ProposalType
  /\ pending \in Seq(EntryType)
  /\ lastSeq \in Nat
  /\ watermark \in [Member -> Nat]
  /\ \A m \in Member : watermark[m] <= lastSeq
  /\ \A i \in 1..Len(pending) : EntrySeq(pending[i]) <= lastSeq
  /\ \A i \in 1..Len(pending) : EntryEpochOf(pending[i]) <= epoch
  /\ \A p \in proposals : p.entryEpoch <= epoch

\* I20：每条消息对每个成员至多投递一次（按 <<kind, msg, member>> 身份判断）。
AtMostOnce ==
  \A i, j \in 1..Len(log) : i # j => LogKey(log[i]) # LogKey(log[j])

\* I20：每次人类发言后的 bot 回合数不超过上限。
HandoffCap == handoff <= HandoffLimit
BotTurnsBounded == HandoffCap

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

\* 队序单调：pending 按 seq 严格递增且不超过 lastSeq；Accept 后移队尾保持该不变量。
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

\* 每个等待中的提议都在 pending 队内以 proposal 状态存在，接受或回收时二者同步维护。
ProposalInQueue ==
  \A p \in proposals :
    \E i \in 1..Len(pending) : MatchesProposal(pending[i], p)

\* 当前纪元所有普通待投项都严格高于目标成员水位，防止 Accept/降级后出现永久跳过项。
NoPendingBelowWatermark ==
  \A i \in 1..Len(pending) :
    (pending[i].status = "pending" /\ pending[i].entryEpoch = epoch) =>
      watermark[pending[i].member] < pending[i].seq

\* 日志中 bot 投递必须已有同消息同成员的人类投递前缀；队内 bot 项也必须能追溯该人类前缀。
HumanPrefix ==
  /\ \A k \in 1..Len(log) :
       log[k].kind = "bot" =>
         \E j \in 1..(k - 1) :
           /\ log[j].kind = "human"
           /\ log[j].msg = log[k].msg
           /\ log[j].member = log[k].member
  /\ \A i \in 1..Len(pending) :
       pending[i].kind = "bot" =>
         \E j \in 1..Len(log) :
           /\ log[j].kind = "human"
           /\ log[j].msg = pending[i].msg
           /\ log[j].member = pending[i].member

\* I20：重启只从表恢复 epoch / handoff / log / proposals / pending / lastSeq / watermark，不重置上限。
RestartKeepsCounters ==
  UNCHANGED <<epoch, handoff, log, proposals, pending, lastSeq, watermark>>

I20 == AtMostOnce /\ HandoffCap /\ BotTurnsBounded /\ NoLateDeliveryWhilePaused
I7 == ProposalOnlyWhenBroader /\ ProposalNotDelivered

THEOREM Safety ==
  Spec =>
    /\ []I20
    /\ []I7
    /\ []TypeOK
    /\ []QueueOrderMonotonic
    /\ []ProposalInQueue
    /\ []NoPendingBelowWatermark
    /\ []HumanPrefix

=============================================================================
