---- MODULE MCroom ----
EXTENDS room
CONSTANTS a, b
MemberVal == {a, b}
MsgVal == {1}
ModeVal == [m \in MemberVal |-> IF m = a THEN 1 ELSE 3]
CeilingVal == [x \in MsgVal |-> IF x = 1 THEN 1 ELSE 3]
EpochBound == epoch <= 2
QueueBound == Len(pending) <= 5 /\ lastSeq <= 8
\* Accept 由 room.tla 的 Next 暴露；固定 a(低模式)/b(高模式) 与 Ceiling=1 使提议生成、原地降级与队尾重排可达。
====
