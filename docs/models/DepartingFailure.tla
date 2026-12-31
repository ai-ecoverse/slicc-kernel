---- MODULE DepartingFailure ----
(* Failure edges of DepartingCreate. One joining create of a child under the
   source of a selected orphan move, after its last peer's release was seen.
   A second creator is disjoint and may instead make an exclusive copy.
   No retries, future peers or ownership decisions.

   Begin: orphans starts its pass before finishRenames queries/reads the index.
   WaitScan registers on OrphanPass.changed before any in-flight create. An index
   failure reaches the outer catch/finally (EndError): the pass is cleared and
   its waiters receive the error, rather than an ordinary claim attempt.
   Dispatch wakes scan waiters after publishing the current record. StartMove
   installs its replay barrier. FailMove throws before writing a child, and the
   replayRecord finally removes the barrier and resolves done. This is NOT the
   end of the parent orphan pass: after waking, MoveWake re-enters normal checks
   and WaitPass still finds the dispatched record. DisjointFree checks the other
   create need not wait here. Defer is the successful recording of the normal
   retry and reservation by finishRename/deferReplay. End releases the pass and wakes its waiters.
   Retry checks again; Claim includes the ordinary reservedOp check.
   A source still reserved in this bound yields EBUSY, or ENOSPC (refusal). The disjoint copy may fail
   after creating its child, recording a mode and staging its bytes. CopyAbort,
   CopyUnlink and CopyRemoveMeta run inside admission; CopyReturn occurs after
   unwinding the copy. The normal rollback case erases the staged data, created
   file and mode. A copy that finds another file at the name than the one it made leaves it there
   (outdated, CheckedFile). CopyRemoveError separately permits rm itself to fail: the
   copy reports ENOSPC, but physical rollback is not then guaranteed. No
   result here authorizes deleting a name newly occupied by another actor.
   No authority is inferred for the destination after a failed replay; later
   retries/backoff and other cleanup failures are not modeled.

   FailClosed: a create that actually waited on a failed scan gets its error,
   not permission to mutate. NoPrematureClaim: the crossing create cannot be
   admitted while failure is being deferred. Released: the completed attempt has
   no live replay barrier or orphan pass; this says nothing about durable intent
   retirement. CleanReturn: a copy reporting failure did not bypass a still-
   running cleanup. An actual failed unlink may leave a child. Reserved: the
   source reservation is not bypassed. Each Broken configuration switches off
   one guard; no timing/membership heuristic is used.
   This model ends before the next retry and does not prove all error paths.
   Code:
   src/fs/opfs.ts OpfsFs.creationOp 820cd43a
   src/fs/opfs.ts OpfsFs.creationBlocked 67d602c9
   src/fs/opfs.ts OpfsFs.peerOp 9589d3ac
   src/fs/opfs.ts OpfsFs.alonePlain ab21f74b
   src/fs/opfs.ts OpfsFs.copyFile e2250478
   src/fs/opfs.ts OpfsFs.copyInto 9185845e
   src/fs/opfs.ts OpfsFs.rm 32b7a2b6
   src/fs/opfs.ts OpfsFs.orphans 5b642d37
   src/fs/opfs.ts OpfsFs.finishRename f70a382e
   src/fs/opfs.ts OpfsFs.replayRecord 0ec0f594
   src/fs/opfs.ts OpfsFs.deferReplay 63dc52ca
   src/fs/opfs.ts OpfsFs.reservedOp 2e58ec75
   src/fs/orphan-pass.ts OrphanPass.dispatch a1cfb7bc
   src/fs/orphan-pass.ts OrphanPass.end 64dce890
   src/fs/orphan-pass.ts OrphanPass.blocked b3d51375
*)
CONSTANTS FixError, FixPass, FixRelease, FixReserved, FixUnwind
C == "source"
U == "disjoint"
Ops == {C,U}
VARIABLES stage, pass, barrier, held, pc, claimed, output
vars == <<stage,pass,barrier,held,pc,claimed,output>>
Init == /\ stage = "idle" /\ pass = "none" /\ barrier = FALSE /\ held = FALSE
        /\ pc = [i \in Ops |-> "joining"] /\ claimed = {} /\ output = {}
Begin == /\ stage = "idle" /\ stage' = "scan" /\ pass' = "unknown"
         /\ UNCHANGED <<barrier,held,pc,claimed>>
PC(i, state) == pc' = [pc EXCEPT ![i] = state]
Joined(i) == /\ stage # "idle" /\ pc[i] = "joining" /\ PC(i,"checking")
             /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
WaitScan(i) == /\ pc[i] = "checking" /\ pass = "unknown" /\ PC(i,"waitScan")
               /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
Dispatch == /\ stage = "scan" /\ stage' = "dispatched" /\ pass' = "source"
            /\ pc' = [i \in Ops |-> IF pc[i] = "waitScan" THEN "retry" ELSE pc[i]]
            /\ UNCHANGED <<barrier,held,claimed>>
EndError == /\ stage = "scan" /\ stage' = "error"
            /\ pass' = IF FixRelease THEN "none" ELSE pass
            /\ pc' = [i \in Ops |-> IF pc[i] = "waitScan" THEN IF FixError THEN "error" ELSE "ignored" ELSE pc[i]]
            /\ UNCHANGED <<barrier,held,claimed>>
StartMove == /\ stage = "dispatched" /\ stage' = "moving" /\ barrier' = TRUE
             /\ UNCHANGED <<pass,held,pc,claimed>>
WaitMove == /\ pc[C] = "checking" /\ barrier /\ PC(C,"waitMove")
            /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
FailMove == /\ stage = "moving" /\ stage' = "deferring" /\ barrier' = FALSE
            /\ pc' = [i \in Ops |-> IF pc[i] = "waitMove" THEN "retry" ELSE pc[i]]
            /\ UNCHANGED <<pass,held,claimed>>
NeedPass(i) == i = C /\ pass = "source" /\ (FixPass \/ stage # "deferring")
WaitPass(i) == /\ pc[i] = "checking" /\ ~barrier /\ NeedPass(i) /\ PC(i,"waitPass")
               /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
Defer == /\ stage = "deferring" /\ stage' = "deferred" /\ held' = TRUE
         /\ UNCHANGED <<pass,barrier,pc,claimed>>
End == /\ stage = "deferred" /\ stage' = "end"
       /\ pass' = IF FixRelease THEN "none" ELSE pass
       /\ pc' = [i \in Ops |-> IF pc[i] = "waitPass" THEN "retry" ELSE pc[i]]
       /\ UNCHANGED <<barrier,held,claimed>>
Retry(i) == /\ pc[i] \in {"retry","ignored"} /\ PC(i,"checking")
            /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
Admit(i) == /\ pc[i] = "checking" /\ pass # "unknown" /\ (i = C => ~barrier /\ ~NeedPass(i))
            /\ PC(i,"admitted") /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
Claim(i) == /\ pc[i] = "admitted" /\ PC(i, IF i=C /\ held /\ FixReserved THEN "busy" ELSE "ok")
            /\ claimed' = IF pc'[i] = "ok" THEN claimed \cup {i} ELSE claimed
            /\ UNCHANGED <<stage,pass,barrier,held>>
NormalStep == Begin \/ Dispatch \/ EndError \/ StartMove \/ FailMove \/ Defer \/ End \/ WaitMove \/
        \E i \in Ops: Joined(i) \/ WaitScan(i) \/ WaitPass(i) \/ Retry(i) \/ Admit(i) \/ Claim(i)
CopyStep(before, after, bits) == /\ pc[U] = before /\ PC(U,after) /\ output' = bits
                                 /\ UNCHANGED <<stage,pass,barrier,held,claimed>>
CopyStart == CopyStep("admitted", "claimOutput", {"copying"})
CopyClaim == CopyStep("claimOutput", "stampOutput", output \cup {"child"})
CopyStamp == CopyStep("stampOutput", "writing", output \cup {"mode"})
CopyWriteError == CopyStep("writing", "aborting", output \cup {"staged"})
CopyAbort == CopyStep("aborting", "unlinking", output \ {"staged"})
CopyUnlink == CopyStep("unlinking", "removingMeta", output \ {"child"})
CopyRemoveMeta == CopyStep("removingMeta", "unwinding", output \ {"mode"})
CopyRemoveError == CopyStep("unlinking", "unwinding", output \cup {"removeFailed"})
CopyReturn == CopyStep("unwinding", "ENOSPC", output \ {"copying"})
EarlyReturn == /\ ~FixUnwind /\ CopyStep("removingMeta", "ENOSPC", output \ {"copying"})
Next == (NormalStep /\ UNCHANGED output) \/ CopyStart \/ CopyClaim \/ CopyStamp \/ CopyWriteError
        \/ CopyAbort \/ CopyUnlink \/ CopyRemoveMeta \/ CopyRemoveError \/ CopyReturn \/ EarlyReturn
Spec == Init /\ [][Next]_vars
TypeOK == /\ pass \in {"none","unknown","source"} /\ claimed \subseteq Ops
          /\ barrier \in BOOLEAN /\ held \in BOOLEAN
CleanReturn == pc[U] = "ENOSPC" => "copying" \notin output /\ "staged" \notin output
                                   /\ ("removeFailed" \in output \/ output = {})
FailClosed == \A i \in Ops: pc[i] # "ignored"
NoPrematureClaim == stage = "deferring" => pc[C] \notin {"admitted","ok"}
Released == stage \in {"end","error"} => pass = "none" /\ ~barrier
Reserved == held => C \notin claimed
DisjointFree == pass = "source" /\ pc[U] = "checking" => ENABLED Admit(U)
====
