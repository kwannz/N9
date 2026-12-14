------------------------------ MODULE recursive ------------------------------
(*
  职责：P52 递归研发的抽象规格，覆盖分解、预算、验证/合并、终局合入审批与崩溃重放。
  边界：与 recursiveDev.ts 对应；不建模真实 git/子代理，只建模副作用与 journal 的顺序。
  不变量：TypeOK/TaskBound/DepthBound/OneMergePerParent/ReplayIsIdempotent/MergeEqualsVerified/
          NoHooks/HooksNeverRun/LandRequiresAllVerified。
  可检常量：MaxTasks = 5, MaxDepth = 3, MaxCommits = 2, MaxParents = 2。
*)

EXTENDS Naturals, FiniteSets

CONSTANTS MaxTasks, MaxDepth, MaxCommits, MaxParents

TaskIds == 1..MaxTasks
ParentIds == 0..MaxParents
Commits == 1..MaxCommits
None == 0
RuntimeModes == {"approval-required", "auto-accept-edits", "auto", "full-access"}
\* 验证键不带提交号：提交号维度会把 journal 的状态空间放大到无法检验，
\* 而幂等性只关心“这一步是否已经落账”。
Kinds == {"dispatch", "issue", "resolve", "verify", "merge"}
EffectKeys == Kinds \X TaskIds

VARIABLES tasks, issues, merges, hooks, depth, verified, merged, merging, journal, unlogged,
          runtimeMode, landApproved, landed

vars == <<tasks, issues, merges, hooks, depth, verified, merged, merging, journal, unlogged,
          runtimeMode, landApproved, landed>>

Init ==
  /\ tasks = 0
  /\ issues = 0
  /\ merges = 0
  /\ hooks = 0
  /\ depth = 0
  /\ verified = [t \in TaskIds |-> None]
  /\ merged = [t \in TaskIds |-> None]
  /\ merging = [p \in ParentIds |-> 0]
  /\ journal = {}
  /\ unlogged = {}
  /\ runtimeMode \in RuntimeModes
  /\ landApproved = FALSE
  /\ landed = FALSE

(* 派发一个叶子任务；journal 里已有这个键时重放不会再派发。
   journaled = FALSE 表示崩溃：“副作用已落但 journal 未写”，Replay 负责补写。 *)
Dispatch(t, journaled) ==
  /\ t \in TaskIds
  /\ tasks < MaxTasks
  /\ unlogged = {}
  /\ landed = FALSE
  /\ <<"dispatch", t>> \notin journal
  /\ (IF journaled
        THEN journal' = journal \cup {<<"dispatch", t>>}
        ELSE journal' = journal)
  /\ unlogged' = IF journaled THEN {} ELSE {<<"dispatch", t>>}
  /\ tasks' = tasks + 1
  /\ UNCHANGED <<issues, merges, hooks, depth, verified, merged, merging,
                 runtimeMode, landApproved, landed>>

(* 每个子任务建本地 issue；重放不重复建。 *)
CreateIssue(t, journaled) ==
  /\ t \in TaskIds
  /\ unlogged = {}
  /\ landed = FALSE
  /\ <<"issue", t>> \notin journal
  /\ (IF journaled
        THEN journal' = journal \cup {<<"issue", t>>}
        ELSE journal' = journal)
  /\ unlogged' = IF journaled THEN {} ELSE {<<"issue", t>>}
  /\ issues' = issues + 1
  /\ UNCHANGED <<tasks, merges, hooks, depth, verified, merged, merging,
                 runtimeMode, landApproved, landed>>

(* 分解让深度加一，但永不超过 MaxDepth；超限的分解没有对应动作，等价于被拒。 *)
Decompose ==
  /\ depth < MaxDepth
  /\ landed = FALSE
  /\ depth' = depth + 1
  /\ UNCHANGED <<tasks, issues, merges, hooks, verified, merged, merging, journal, unlogged,
                 runtimeMode, landApproved, landed>>

Verify(t, c, journaled) ==
  /\ t \in TaskIds
  /\ c \in Commits
  /\ merged[t] = None
  /\ unlogged = {}
  /\ landed = FALSE
  /\ <<"verify", t>> \notin journal
  /\ (IF journaled
        THEN journal' = journal \cup {<<"verify", t>>}
        ELSE journal' = journal)
  /\ unlogged' = IF journaled THEN {} ELSE {<<"verify", t>>}
  /\ verified' = [verified EXCEPT ![t] = c]
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, merged, merging,
                 runtimeMode, landApproved, landed>>

(* 冲突 -> 解决者代理 -> 再验证：解决任务计入 tasks，并写回新的验证提交号。
   只在该任务尚未合并时发生，所以 I9 的 merged = verified 不会被改写。 *)
Resolve(t, c, journaled) ==
  /\ t \in TaskIds
  /\ c \in Commits
  /\ tasks < MaxTasks
  /\ merged[t] = None
  /\ unlogged = {}
  /\ landed = FALSE
  /\ <<"resolve", t>> \notin journal
  /\ (IF journaled
        THEN journal' = journal \cup {<<"resolve", t>>}
        ELSE journal' = journal)
  /\ unlogged' = IF journaled THEN {} ELSE {<<"resolve", t>>}
  /\ tasks' = tasks + 1
  /\ verified' = [verified EXCEPT ![t] = c]
  /\ UNCHANGED <<issues, merges, hooks, depth, merged, merging,
                 runtimeMode, landApproved, landed>>

BeginMerge(p) ==
  /\ p \in ParentIds
  /\ merging[p] = 0
  /\ landed = FALSE
  /\ merging' = [merging EXCEPT ![p] = 1]
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, journal, unlogged,
                 runtimeMode, landApproved, landed>>

(* 合并的提交号只取自 verified；hooks 保持不变（从不执行）。 *)
Merge(p, t, journaled) ==
  /\ p \in ParentIds
  /\ t \in TaskIds
  /\ merging[p] = 1
  /\ verified[t] # None
  /\ unlogged = {}
  /\ landed = FALSE
  /\ <<"merge", t>> \notin journal
  /\ (IF journaled
        THEN journal' = journal \cup {<<"merge", t>>}
        ELSE journal' = journal)
  /\ unlogged' = IF journaled THEN {} ELSE {<<"merge", t>>}
  /\ merged' = [merged EXCEPT ![t] = verified[t]]
  /\ merges' = merges + 1
  /\ hooks' = hooks
  /\ UNCHANGED <<tasks, issues, depth, verified, merging,
                 runtimeMode, landApproved, landed>>

EndMerge(p) ==
  /\ p \in ParentIds
  /\ merging[p] = 1
  /\ landed = FALSE
  /\ merging' = [merging EXCEPT ![p] = 0]
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, journal, unlogged,
                 runtimeMode, landApproved, landed>>

(* 崩溃后重放“副作用已落但 journal 未写”的步骤：只补写 journal，不重复副作用。 *)
Replay ==
  /\ unlogged # {}
  /\ landed = FALSE
  /\ journal' = journal \cup unlogged
  /\ unlogged' = {}
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, merging,
                 runtimeMode, landApproved, landed>>

(* 所有任务均已验证并合并到集成头、无在途合并与崩溃窗口，且尚未终局合入。 *)
LandReady ==
  /\ unlogged = {}
  /\ tasks = MaxTasks
  /\ depth = MaxDepth
  /\ merges = MaxTasks
  /\ \A t \in TaskIds : merged[t] # None /\ merged[t] = verified[t]
  /\ \A p \in ParentIds : merging[p] = 0
  /\ landed = FALSE

(* 非 full-access 的终局人工审批：只有在全部验证/合并完成后才能置位。 *)
ApproveLand ==
  /\ runtimeMode # "full-access"
  /\ landApproved = FALSE
  /\ LandReady
  /\ landApproved' = TRUE
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, merging, journal, unlogged,
                 runtimeMode, landed>>

(* full-access：前置严审完成且集成就绪后，跳过人工审批直接终局合入。 *)
FullAccessAutoLand ==
  /\ runtimeMode = "full-access"
  /\ LandReady
  /\ landed' = TRUE
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, merging, journal, unlogged,
                 runtimeMode, landApproved>>

(* 非 full-access：必须已获显式人工审批，才允许终局合入。 *)
ApprovalLand ==
  /\ runtimeMode # "full-access"
  /\ landApproved = TRUE
  /\ LandReady
  /\ landed' = TRUE
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, merging, journal, unlogged,
                 runtimeMode, landApproved>>

Terminal ==
  /\ unlogged = {}
  /\ tasks = MaxTasks
  /\ depth = MaxDepth
  /\ merges = MaxTasks
  /\ \A t \in TaskIds : merged[t] # None
  /\ \A p \in ParentIds : merging[p] = 0
  /\ landed = TRUE

StutterAtTerminal == Terminal /\ UNCHANGED vars

Next ==
  \/ \E t \in TaskIds, journaled \in BOOLEAN :
       Dispatch(t, journaled) \/ CreateIssue(t, journaled)
  \/ Decompose
  \/ \E t \in TaskIds, c \in Commits, journaled \in BOOLEAN :
       Verify(t, c, journaled) \/ Resolve(t, c, journaled)
  \/ \E p \in ParentIds : BeginMerge(p) \/ EndMerge(p)
  \/ \E p \in ParentIds, t \in TaskIds, journaled \in BOOLEAN :
       Merge(p, t, journaled)
  \/ Replay
  \/ ApproveLand
  \/ FullAccessAutoLand
  \/ ApprovalLand
  \/ StutterAtTerminal

FairDispatch == \E t \in TaskIds : Dispatch(t, TRUE)

Spec == Init /\ [][Next]_vars /\ WF_vars(FairDispatch)

TypeOK ==
  /\ tasks \in 0..MaxTasks
  /\ issues \in Nat
  /\ merges \in Nat
  /\ hooks \in Nat
  /\ depth \in 0..MaxDepth
  /\ verified \in [TaskIds -> Commits \cup {None}]
  /\ merged \in [TaskIds -> Commits \cup {None}]
  /\ merging \in [ParentIds -> 0..1]
  /\ journal \in SUBSET EffectKeys
  /\ unlogged \in SUBSET EffectKeys
  /\ Cardinality(unlogged) <= 1
  /\ runtimeMode \in RuntimeModes
  /\ landApproved \in BOOLEAN
  /\ landed \in BOOLEAN

TaskBound ==
  tasks <= MaxTasks

DepthBound ==
  depth <= MaxDepth

OneMergePerParent ==
  \A p \in ParentIds : merging[p] <= 1

(* 已落地的副作用：journal 中的键，加上崩溃窗口里尚未写日志的那一个。 *)
Landed == journal \cup unlogged

ReplayIsIdempotent ==
  /\ tasks = Cardinality({k \in Landed : k[1] = "dispatch"})
      + Cardinality({k \in Landed : k[1] = "resolve"})
  /\ issues = Cardinality({k \in Landed : k[1] = "issue"})
  /\ merges = Cardinality({k \in Landed : k[1] = "merge"})

MergeEqualsVerified ==
  \A t \in TaskIds : merged[t] # None => merged[t] = verified[t]

NoHooks ==
  hooks = 0

HooksNeverRun ==
  [][ hooks' = hooks ]_vars

(* 终局合入只可能发生在全部任务已验证且合并、无在途合并/崩溃窗口之后；
   full-access 自动合入无需审批，其他模式必须有显式审批且不得绕过。 *)
LandRequiresAllVerified ==
  landed =>
    /\ \A t \in TaskIds : merged[t] # None /\ merged[t] = verified[t]
    /\ \A p \in ParentIds : merging[p] = 0
    /\ unlogged = {}
    /\ ((runtimeMode = "full-access" /\ landApproved = FALSE)
        \/ (runtimeMode # "full-access" /\ landApproved = TRUE))

=============================================================================
