------------------------------ MODULE process ------------------------------
(*
  P31 流程引擎的抽象规格：阶段、门禁裁决、纠正、升级、人工、取消与换模型。

  与 apps/server/src/workflows/process/phase.ts 的对应关系：
  - phase 对应 ProcessState.current（0..MaxPhases，MaxPhases 表示全部完成前的最后一个下标+1）；
  - lastVerdicts 对应一次 advance 看到的裁决数组；
  - corrections 对应 ProcessState.corrections，MaxCorrections 固定为 2；
  - rung 对应 primary -> stronger -> human 的升级阶梯；
  - messages 是已投递的阶段消息数，取消后不再增长；
  - modelSwitches 是换模型次数，它不改变 phase / corrections / rung / lastVerdicts。

  不变量（TLC 应无死锁地检查通过，或每个反例都能在真实代码上重放）：
  - NoSkip：一次推进最多一个阶段；
  - InconclusiveNoAdvance：当前裁决不全为 VERIFIED 时阶段不前进；
  - BoundedCorrections：纠正次数不超过 MaxCorrections；
  - NoPhaseMessagesAfterCancel：取消后不再有阶段消息；
  - ModelSwitchKeepsState：换模型只增加 modelSwitches；
  - EventuallySettles：公平调度下自动路径最终到人工/完成/取消。
*)

EXTENDS Naturals

CONSTANTS MaxPhases, MaxGates, MaxCorrections

Verdicts == {"VERIFIED", "NOT VERIFIED", "INCONCLUSIVE"}
Rungs == {"primary", "stronger", "human"}
Statuses == {"running", "paused", "awaiting-human", "complete", "cancelled"}

VARIABLES phase, corrections, rung, status, messages, modelSwitches, lastVerdicts

vars == <<phase, corrections, rung, status, messages, modelSwitches, lastVerdicts>>

AllVerified(v) == \A i \in 1..MaxGates : v[i] = "VERIFIED"

Init ==
  /\ phase = 0
  /\ corrections = 0
  /\ rung = "primary"
  /\ status = "running"
  /\ messages = 0
  /\ modelSwitches = 0
  /\ lastVerdicts = [i \in 1..MaxGates |-> "INCONCLUSIVE"]

PhaseSubmission(v) ==
  /\ v \in [1..MaxGates -> Verdicts]
  /\ lastVerdicts' = v
  /\ messages' = messages + 1
  /\ modelSwitches' = modelSwitches

SubmitAdvance(v) ==
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ AllVerified(v)
  /\ phase < MaxPhases
  /\ phase' = phase + 1
  /\ corrections' = 0
  /\ rung' = "primary"
  /\ status' = "running"

SubmitComplete(v) ==
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ AllVerified(v)
  /\ phase = MaxPhases
  /\ phase' = phase
  /\ corrections' = 0
  /\ rung' = "primary"
  /\ status' = "complete"

SubmitRetry(v) ==
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ ~AllVerified(v)
  /\ corrections < MaxCorrections
  /\ phase' = phase
  /\ corrections' = corrections + 1
  /\ rung' = rung
  /\ status' = "running"

SubmitEscalate(v) ==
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
  /\ PhaseSubmission(v)
  /\ status = "running"
  /\ ~AllVerified(v)
  /\ corrections = MaxCorrections
  /\ rung = "stronger"
  /\ phase' = phase
  /\ corrections' = corrections
  /\ rung' = "human"
  /\ status' = "awaiting-human"

Pause ==
  /\ status = "running"
  /\ status' = "paused"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts>>

Resume ==
  /\ status = "paused"
  /\ status' = "running"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts>>

SwitchModel ==
  /\ status \in {"running", "paused", "awaiting-human"}
  /\ modelSwitches' = modelSwitches + 1
  /\ UNCHANGED <<phase, corrections, rung, status, messages, lastVerdicts>>

HumanRetry ==
  /\ status = "awaiting-human"
  /\ status' = "running"
  /\ corrections' = 0
  /\ rung' = "primary"
  /\ UNCHANGED <<phase, messages, modelSwitches, lastVerdicts>>

HumanStop ==
  /\ status = "awaiting-human"
  /\ status' = "complete"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts>>

Cancel ==
  /\ status \in {"running", "paused", "awaiting-human"}
  /\ status' = "cancelled"
  /\ UNCHANGED <<phase, corrections, rung, messages, modelSwitches, lastVerdicts>>

Next ==
  \/ \E v \in [1..MaxGates -> Verdicts] :
       \/ SubmitAdvance(v)
       \/ SubmitComplete(v)
       \/ SubmitRetry(v)
       \/ SubmitEscalate(v)
       \/ SubmitAskHuman(v)
  \/ Pause
  \/ Resume
  \/ SwitchModel
  \/ HumanRetry
  \/ HumanStop
  \/ Cancel

FairSubmission ==
  \E v \in [1..MaxGates -> Verdicts] :
    SubmitAdvance(v) \/ SubmitComplete(v) \/ SubmitRetry(v)
    \/ SubmitEscalate(v) \/ SubmitAskHuman(v)

Spec ==
  Init
  /\ [][Next]_vars
  /\ WF_vars(FairSubmission)

TypeOK ==
  /\ phase \in 0..MaxPhases
  /\ corrections \in 0..MaxCorrections
  /\ rung \in Rungs
  /\ status \in Statuses
  /\ messages \in Nat
  /\ modelSwitches \in Nat
  /\ lastVerdicts \in [1..MaxGates -> Verdicts]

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
