------------------------------ MODULE process ------------------------------
(*
  职责：P31 流程引擎抽象规格：澄清/确认/执行三阶段、阶段、门禁裁决、纠正/升级/人工、暂停、取消与换模型。
  边界：与 process/phase.ts、process/clarifySpec.ts 对应；不建模真实线程与模型，只建模状态转移与公平调度。
  不变量：NoSkip、InconclusiveNoAdvance、BoundedCorrections、NoPhaseMessagesAfterCancel、ModelSwitchKeepsState、EventuallySettles。
*)

EXTENDS Naturals

CONSTANTS MaxPhases, MaxGates, MaxCorrections

Verdicts == {"VERIFIED", "NOT VERIFIED", "INCONCLUSIVE"}
Rungs == {"primary", "stronger", "human"}
Statuses == {"running", "paused", "awaiting-human", "complete", "cancelled"}
Stages == {"clarify", "confirm", "execute"}
Decisions == {"approve", "revise", "cancel"}

VARIABLES phase, corrections, rung, status, messages, modelSwitches, lastVerdicts, stage

vars == <<phase, corrections, rung, status, messages, modelSwitches, lastVerdicts, stage>>

AllVerified(v) == \A i \in 1..MaxGates : v[i] = "VERIFIED"

\* 只写计数器的自增；活性模型用 MC 把它覆盖成恒等，计数器不出现在任何使能条件里。
Inc(n) == n + 1

Init ==
  /\ phase = 0
  /\ corrections = 0
  /\ rung = "primary"
  /\ status = "running"
  /\ messages = 0
  /\ modelSwitches = 0
  /\ lastVerdicts = [i \in 1..MaxGates |-> "INCONCLUSIVE"]
  /\ stage = "clarify"

\* ClarifyLoop：单步追问循环；ready 为真时进入 ConfirmSpec，否则继续澄清。
\* 没有跳过出口，messages 记录每轮提问。
ClarifyLoop(ready) ==
  /\ ready \in BOOLEAN
  /\ status = "running"
  /\ stage = "clarify"
  /\ messages' = Inc(messages)
  /\ stage' = IF ready THEN "confirm" ELSE "clarify"
  /\ UNCHANGED <<phase, corrections, rung, modelSwitches, lastVerdicts, status>>

\* ConfirmSpec：approve 进入 Execute；revise 退回 ClarifyLoop；cancel 终止。
ConfirmSpec(decision) ==
  /\ decision \in Decisions
  /\ status = "running"
  /\ stage = "confirm"
  /\ stage' = CASE decision = "approve" -> "execute"
                  [] decision = "revise" -> "clarify"
                  [] OTHER -> "confirm"
  /\ status' = IF decision = "cancel" THEN "cancelled" ELSE "running"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts>>

PhaseSubmission(v) ==
  /\ v \in [1..MaxGates -> Verdicts]
  /\ lastVerdicts' = v
  /\ messages' = Inc(messages)
  /\ modelSwitches' = modelSwitches
  /\ stage' = stage

SubmitAdvance(v) ==
  /\ stage = "execute"
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ AllVerified(v)
  /\ phase < MaxPhases
  /\ phase' = phase + 1
  /\ corrections' = 0
  /\ rung' = "primary"
  /\ status' = "running"

SubmitComplete(v) ==
  /\ stage = "execute"
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ AllVerified(v)
  /\ phase = MaxPhases
  /\ phase' = phase
  /\ corrections' = 0
  /\ rung' = "primary"
  /\ status' = "complete"

SubmitRetry(v) ==
  /\ stage = "execute"
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ ~AllVerified(v)
  /\ corrections < MaxCorrections
  /\ phase' = phase
  /\ corrections' = corrections + 1
  /\ rung' = rung
  /\ status' = "running"

SubmitEscalate(v) ==
  /\ stage = "execute"
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ ~AllVerified(v)
  /\ corrections = MaxCorrections
  /\ rung = "primary"
  /\ phase' = phase
  /\ corrections' = 0
  /\ rung' = "stronger"
  /\ status' = "running"

SubmitAskHuman(v) ==
  /\ stage = "execute"
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ ~AllVerified(v)
  /\ corrections = MaxCorrections
  /\ rung = "stronger"
  /\ phase' = phase
  /\ corrections' = corrections
  /\ rung' = "human"
  /\ status' = "awaiting-human"

\* Execute：规格确认后进入既有门禁/纠正/升级阶段机。
Execute(v) ==
  /\ stage = "execute"
  /\ (SubmitAdvance(v)
      \/ SubmitComplete(v)
      \/ SubmitRetry(v)
      \/ SubmitEscalate(v)
      \/ SubmitAskHuman(v))

Pause ==
  /\ status = "running"
  /\ status' = "paused"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts, stage>>

Resume ==
  /\ status = "paused"
  /\ status' = "running"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts, stage>>

SwitchModel ==
  /\ status \in {"running", "paused", "awaiting-human"}
  /\ modelSwitches' = Inc(modelSwitches)
  /\ UNCHANGED <<phase, corrections, rung, status, messages, lastVerdicts, stage>>

HumanRetry ==
  /\ status = "awaiting-human"
  /\ status' = "running"
  /\ corrections' = 0
  /\ rung' = "primary"
  /\ UNCHANGED <<phase, messages, modelSwitches, lastVerdicts, stage>>

HumanStop ==
  /\ status = "awaiting-human"
  /\ status' = "complete"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts, stage>>

Cancel ==
  /\ status \in {"running", "paused", "awaiting-human"}
  /\ status' = "cancelled"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts, stage>>

Terminal == status \in {"complete", "cancelled"}
StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ \E ready \in BOOLEAN : ClarifyLoop(ready)
  \/ \E decision \in Decisions : ConfirmSpec(decision)
  \/ \E v \in [1..MaxGates -> Verdicts] : Execute(v)
  \/ Pause
  \/ Resume
  \/ SwitchModel
  \/ HumanRetry
  \/ HumanStop
  \/ Cancel
  \/ StutterAtTerminal

FairClarify == ClarifyLoop(TRUE)
FairConfirm == ConfirmSpec("approve") \/ ConfirmSpec("cancel")
FairSubmission ==
  \E v \in [1..MaxGates -> Verdicts] : Execute(v)

\* 强公平：暂停/恢复可以无限交替，但公平提交只要反复可用就必须反复发生，
\* 否则运行可以被暂停按钮饿死；弱公平让暂停最终被显式恢复。
\* 澄清与规格确认同样需要强公平推进，否则无限追问或无限退回会让运行永不收敛。
Spec ==
  Init
  /\ [][Next]_vars
  /\ SF_vars(FairClarify)
  /\ SF_vars(FairConfirm)
  /\ SF_vars(FairSubmission)
  /\ WF_vars(Resume)

TypeOK ==
  /\ phase \in 0..MaxPhases
  /\ corrections \in 0..MaxCorrections
  /\ rung \in Rungs
  /\ status \in Statuses
  /\ messages \in Nat
  /\ modelSwitches \in Nat
  /\ lastVerdicts \in [1..MaxGates -> Verdicts]
  /\ stage \in Stages

NoSkip ==
  [][ phase' = phase \/ phase' = phase + 1 ]_vars

InconclusiveNoAdvance ==
  [][ (~AllVerified(lastVerdicts')) => phase' = phase ]_vars

BoundedCorrections ==
  corrections <= MaxCorrections

NoPhaseMessagesAfterCancel ==
  [][ status = "cancelled" => messages' = messages ]_vars

ModelSwitchKeepsState ==
  [][ (modelSwitches' = modelSwitches + 1)
      => (phase' = phase /\ corrections' = corrections /\ rung' = rung
          /\ lastVerdicts' = lastVerdicts) ]_vars

EventuallySettles ==
  (status = "running") ~> (status \in {"awaiting-human", "complete", "cancelled"})

=============================================================================
