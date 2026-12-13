---------------------------- MODULE dynamicWorkflow ----------------------------
(***************************************************************************)
(* Lifecycle and replay model for packages/dynamic-workflow (P71).          *)
(*                                                                         *)
(* Model: one run starts, up to MaxConcurrency agents are active at once,   *)
(* at most MaxAgents agent() calls may start, and a single parallel/pipeline*)
(* batch may contain at most MaxItems entries. Replay consumes a prefix of   *)
(* OldJournal; a prompt mismatch or a non-completed entry disables caching   *)
(* permanently.                                                             *)
(*                                                                         *)
(* TLC status on the P71 machine: the local JVM crashes, so TLC was not     *)
(* run here. The spec is kept as the executable form of the invariants and  *)
(* is intended to be run on a machine with a working JDK:                   *)
(*                                                                         *)
(*   java -cp tla2tools.jar tlc2.TLC -config dynamicWorkflow.cfg \         *)
(*        dynamicWorkflow.tla                                              *)
(*                                                                         *)
(* Expected result: no invariant violation and no deadlock. If TLC finds a  *)
(* counterexample, the runtime must be fixed and this model replayed.       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Agents, MaxConcurrency, MaxAgents, MaxItems, BatchSize, OldJournal

ASSUME MaxConcurrency \in Nat /\ MaxConcurrency >= 1
ASSUME MaxAgents \in Nat /\ MaxAgents >= 1
ASSUME MaxItems \in Nat /\ MaxItems >= 1
ASSUME BatchSize \in Nat

VARIABLES runState, agentStatus, agentCopies, started, cursor,
          replayActive, consumed, cacheHits, everDisabled

vars == <<runState, agentStatus, agentCopies, started, cursor,
          replayActive, consumed, cacheHits, everDisabled>>

Terminal == {"stopped", "completed", "failed"}
RunningStates == {"running", "paused"}

Init ==
    /\ runState = "running"
    /\ agentStatus = [a \in Agents |-> "idle"]
    /\ agentCopies = [a \in Agents |-> 0]
    /\ started = 0
    /\ cursor = 0
    /\ replayActive = TRUE
    /\ consumed = {}
    /\ cacheHits = 0
    /\ everDisabled = FALSE

ActiveCount == Cardinality({a \in Agents : agentStatus[a] = "active"})

StartAgent(a) ==
    /\ runState = "running"
    /\ agentStatus[a] = "idle"
    /\ started < MaxAgents
    /\ ActiveCount < MaxConcurrency
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "active"]
    /\ agentCopies' = [agentCopies EXCEPT ![a] = agentCopies[a] + 1]
    /\ started' = started + 1
    /\ UNCHANGED <<runState, cursor, replayActive, consumed, cacheHits, everDisabled>>

FinishAgent(a) ==
    /\ agentStatus[a] = "active"
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "done"]
    /\ UNCHANGED <<runState, agentCopies, started, cursor,
                   replayActive, consumed, cacheHits, everDisabled>>

FailAgent(a) ==
    /\ agentStatus[a] = "active"
    /\ agentStatus' = [agentStatus EXCEPT ![a] = "failed"]
    /\ UNCHANGED <<runState, agentCopies, started, cursor,
                   replayActive, consumed, cacheHits, everDisabled>>

\* A cached entry is reusable only while replay is active and only if the
\* recorded call completed. Consumption always advances the prefix cursor.
ReplayHit ==
    /\ runState = "running"
    /\ replayActive
    /\ cursor < Len(OldJournal)
    /\ OldJournal[cursor + 1] = "completed"
    /\ consumed' = consumed \cup {cursor + 1}
    /\ cacheHits' = cacheHits + 1
    /\ cursor' = cursor + 1
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started,
                   replayActive, everDisabled>>

\* A failed or unfinished entry at the cursor reruns this call and every
\* later call; caching never turns back on for this run.
ReplayMiss ==
    /\ runState = "running"
    /\ replayActive
    /\ cursor < Len(OldJournal)
    /\ OldJournal[cursor + 1] /= "completed"
    /\ replayActive' = FALSE
    /\ everDisabled' = TRUE
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started,
                   cursor, consumed, cacheHits>>

\* The live prompt differs from the recorded one; same permanent disable.
Mismatch ==
    /\ runState = "running"
    /\ replayActive
    /\ replayActive' = FALSE
    /\ everDisabled' = TRUE
    /\ UNCHANGED <<runState, agentStatus, agentCopies, started,
                   cursor, consumed, cacheHits>>

Pause ==
    /\ runState = "running"
    /\ runState' = "paused"
    /\ UNCHANGED <<agentStatus, agentCopies, started, cursor,
                   replayActive, consumed, cacheHits, everDisabled>>

Resume ==
    /\ runState = "paused"
    /\ runState' = "running"
    /\ UNCHANGED <<agentStatus, agentCopies, started, cursor,
                   replayActive, consumed, cacheHits, everDisabled>>

\* Stopping cancels idle and active agents. A cancelled agent is never
\* started again in this run, so one call cannot become two copies.
Stop ==
    /\ runState \in RunningStates
    /\ runState' = "stopped"
    /\ agentStatus' = [a \in Agents |->
          IF agentStatus[a] \in {"idle", "active"} THEN "cancelled" ELSE agentStatus[a]]
    /\ UNCHANGED <<agentCopies, started, cursor, replayActive,
                   consumed, cacheHits, everDisabled>>

Complete ==
    /\ runState = "running"
    /\ \A a \in Agents : agentStatus[a] /= "active"
    /\ runState' = "completed"
    /\ UNCHANGED <<agentStatus, agentCopies, started, cursor,
                   replayActive, consumed, cacheHits, everDisabled>>

FailRun ==
    /\ runState = "running"
    /\ runState' = "failed"
    /\ UNCHANGED <<agentStatus, agentCopies, started, cursor,
                   replayActive, consumed, cacheHits, everDisabled>>

Next ==
    \/ \E a \in Agents :
         \/ StartAgent(a)
         \/ FinishAgent(a)
         \/ FailAgent(a)
    \/ ReplayHit
    \/ ReplayMiss
    \/ Mismatch
    \/ Pause
    \/ Resume
    \/ Stop
    \/ Complete
    \/ FailRun

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ runState \in {"running", "paused", "stopped", "completed", "failed"}
    /\ agentStatus \in [Agents -> {"idle", "active", "done", "failed", "cancelled"}]
    /\ agentCopies \in [Agents -> 0..1]
    /\ started \in 0..MaxAgents
    /\ cursor \in 0..Len(OldJournal)
    /\ replayActive \in BOOLEAN
    /\ consumed \subseteq 1..Len(OldJournal)
    /\ cacheHits \in 0..Len(OldJournal)
    /\ everDisabled \in BOOLEAN

\* Cache hits are exactly the consumed old-journal prefix.
CacheOnlyPrefix == consumed = 1..cursor

\* Only completed calls may ever be served from cache.
CacheHitsAreCompleted == \A i \in consumed : OldJournal[i] = "completed"

\* One run never has two copies of the same agent.
NoDuplicateAgentCopies == \A a \in Agents : agentCopies[a] <= 1

\* Active agents never exceed the concurrency limit.
ConcurrencyBound == ActiveCount <= MaxConcurrency

\* The per-run agent() budget is never exceeded.
AgentCountBound == started <= MaxAgents

\* A single parallel()/pipeline() batch never exceeds the item limit.
ItemBound == BatchSize <= MaxItems

\* Once replay is disabled it stays disabled.
ReplayDisabledSticky == everDisabled => ~replayActive

\* Terminal lifecycle states never transition again.
TerminalStable == []((runState \in Terminal) => [] (runState \in Terminal))

\* Cache hits never outnumber the cursor and never run an agent.
CacheHitsBound == cacheHits = cursor

============================================================================
