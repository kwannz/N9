---- MODULE MCroom ----
EXTENDS room
CONSTANTS a, b
MemberVal == {a, b}
MsgVal == {1}
ModeVal == [m \in MemberVal |-> IF m = a THEN 1 ELSE 3]
CeilingVal == [x \in MsgVal |-> IF x = 1 THEN 1 ELSE 3]
EpochBound == epoch <= 2
====
