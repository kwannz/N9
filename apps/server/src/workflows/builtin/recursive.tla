------------------------------ MODULE recursive ------------------------------
(*
  P52 递归研发（recursive-dev）的抽象规格。

  与 apps/server/src/workflows/builtin/recursiveDev.ts 的对应关系：
  - depth 对应 run 的 depth；Decompose 只在 depth < MaxDepth 时发生，对应分解超限被拒；
  - tasks 是已派发的任务数（含冲突解决任务），对应每棵递归树的预算，MaxTasks 默认 30；
  - journal 记录已完成的副作用步骤；Replay 对应崩溃后的重放，不产生新的副作用；
  - verified / merged 记录验证提交号与实际合并提交号，对应 I9；
  - merging 记录每个父节点同时进行的合并数，对应 I19 的「同一父节点至多一个合并」；
  - hooks 恒为 0：Merge 从不执行仓库 hooks。

  不变量（TLC 应无反例，或每个反例都能在真实代码上重放）：
  - TaskBound (I19)：tasks <= MaxTasks；
  - DepthBound (I19)：depth <= MaxDepth；
  - OneMergePerParent (I19)：每个父节点同时至多一个合并；
  - ReplayIsIdempotent (I19)：副作用计数等于 journal 中对应键的数量，重放 N 次等于 1 次；
  - MergeEqualsVerified (I9)：merged 的提交号恒等于 verified 记录的提交号；
  - NoHooks (I9)：hooks = 0，且任何步骤都不改变它。

  一组可用的 TLC 常量：MaxTasks = 5, MaxDepth = 3, MaxCommits = 2, MaxParents = 2。
*)

EXTENDS Naturals, FiniteSets

CONSTANTS MaxTasks, MaxDepth, MaxCommits, MaxParents

TaskIds == 1..MaxTasks
ParentIds == 0..MaxParents
Commits == 1..MaxCommits
None == 0
Kinds == {"dispatch", "issue", "resolve", "merge"}
EffectKeys == (Kinds \X TaskIds) \cup ({"verify"} \X TaskIds \X Commits)

VARIABLES tasks, issues, merges, hooks, depth, verified, merged, merging, journal

vars == <<tasks, issues, merges, hooks, depth, verified, merged, merging, journal>>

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

(* 派发一个叶子任务；journal 里已有这个键时重放不会再派发。 *)
Dispatch(t) ==
  /\ t \in TaskIds
  /\ tasks < MaxTasks
  /\ <<"dispatch", t>> \notin journal
  /\ journal' = journal \cup {<<"dispatch", t>>}
  /\ tasks' = tasks + 1
  /\ UNCHANGED <<issues, merges, hooks, depth, verified, merged, merging>>

(* 每个子任务建本地 issue；重放不重复建。 *)
CreateIssue(t) ==
  /\ t \in TaskIds
  /\ <<"issue", t>> \notin journal
  /\ journal' = journal \cup {<<"issue", t>>}
  /\ issues' = issues + 1
  /\ UNCHANGED <<tasks, merges, hooks, depth, verified, merged, merging>>

(* 分解让深度加一，但永不超过 MaxDepth；超限的分解没有对应动作，等价于被拒。 *)
Decompose ==
  /\ depth < MaxDepth
  /\ depth' = depth + 1
  /\ UNCHANGED <<tasks, issues, merges, hooks, verified, merged, merging, journal>>

Verify(t, c) ==
  /\ t \in TaskIds
  /\ c \in Commits
  /\ merged[t] = None
  /\ <<"verify", t, c>> \notin journal
  /\ journal' = journal \cup {<<"verify", t, c>>}
  /\ verified' = [verified EXCEPT ![t] = c]
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, merged, merging>>

(* 冲突 -> 解决者代理 -> 再验证：解决任务计入 tasks，并写回新的验证提交号。
   只在该任务尚未合并时发生，所以 I9 的 merged = verified 不会被改写。 *)
Resolve(t, c) ==
  /\ t \in TaskIds
  /\ c \in Commits
  /\ tasks < MaxTasks
  /\ merged[t] = None
  /\ <<"resolve", t>> \notin journal
  /\ journal' = journal \cup {<<"resolve", t>>}
  /\ tasks' = tasks + 1
  /\ verified' = [verified EXCEPT ![t] = c]
  /\ UNCHANGED <<issues, merges, hooks, depth, merged, merging>>

BeginMerge(p) ==
  /\ p \in ParentIds
  /\ merging[p] = 0
  /\ merging' = [merging EXCEPT ![p] = 1]
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, journal>>

(* 合并的提交号只取自 verified；hooks 保持不变（从不执行）。 *)
Merge(p, t) ==
  /\ p \in ParentIds
  /\ t \in TaskIds
  /\ merging[p] = 1
  /\ verified[t] # None
  /\ <<"merge", t>> \notin journal
  /\ journal' = journal \cup {<<"merge", t>>}
  /\ merged' = [merged EXCEPT ![t] = verified[t]]
  /\ merges' = merges + 1
  /\ hooks' = hooks
  /\ UNCHANGED <<tasks, issues, depth, verified, merging>>

EndMerge(p) ==
  /\ p \in ParentIds
  /\ merging[p] = 1
  /\ merging' = [merging EXCEPT ![p] = 0]
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, journal>>

(* 崩溃后重放已 journal 的步骤：所有副作用计数与 journal 都不变。 *)
Replay ==
  /\ UNCHANGED <<tasks, issues, merges, hooks, depth, verified, merged, merging, journal>>

Next ==
  \/ \E t \in TaskIds : Dispatch(t) \/ CreateIssue(t)
  \/ Decompose
  \/ \E t \in TaskIds, c \in Commits : Verify(t, c) \/ Resolve(t, c)
  \/ \E p \in ParentIds : BeginMerge(p) \/ EndMerge(p)
  \/ \E p \in ParentIds, t \in TaskIds : Merge(p, t)
  \/ Replay

FairDispatch == \E t \in TaskIds : Dispatch(t)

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

TaskBound ==
  tasks <= MaxTasks

DepthBound ==
  depth <= MaxDepth

OneMergePerParent ==
  \A p \in ParentIds : merging[p] <= 1

ReplayIsIdempotent ==
  /\ tasks = Cardinality({k \in journal : k[1] = "dispatch"})
      + Cardinality({k \in journal : k[1] = "resolve"})
  /\ issues = Cardinality({k \in journal : k[1] = "issue"})
  /\ merges = Cardinality({k \in journal : k[1] = "merge"})

MergeEqualsVerified ==
  \A t \in TaskIds : merged[t] # None => merged[t] = verified[t]

NoHooks ==
  hooks = 0

HooksNeverRun ==
  [][ hooks' = hooks ]_vars

=============================================================================
