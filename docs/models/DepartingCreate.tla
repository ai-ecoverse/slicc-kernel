---- MODULE DepartingCreate ----
(* A join-first exclusive copy on a shared-capable root. The confirmed last
   peer departs while its flush is outstanding. The mover left a known intent
   and one child still at the source. The recovery below succeeds; this is not
   a test of who owns the intent or of retry policy after a failed recovery.
   The second creator is disjoint. One optional later orphan pass may be queued
   behind this one: it has not started, so cannot gate the disjoint creator.

   Held is the mourner observing the peer's alive lock held, not pending. Gone
   is the subsequent grant: mourn marks that tab departed, clears the flush
   and calls gone. A prune may also schedule a scan but is reversible; it is
   NOT Gone. Neither silence nor a pending-only or missing lock proves death
   (see RemoteWatchLegacy). BeginScan is the separate start of the scheduled
   pass. Joined returns from peered before admission. A call already past its
   join before this scan starts is outside the checked arrival schedule, not
   a prediction about a future replay. Start selects the ordinary
   eligible records and dispatches this record; with one record there is no
   await between selection and dispatch. Move is the actual lock-protected
   transfer, not an effect of an empty census. Finish releases the wait.
   Resolve represents the yielding resolvedForms of the copy operands. Admit
   rechecks the index/current replay after resolution and before registration.
   Claim copies into a vacant destination or reads a source through an alias;
   the ordinary operation decides the outcome, and still checks for EEXIST.
   DisjointFree excludes waiting for an unrelated transfer and QueueFree for
   an unstarted queued scan. There is no look-ahead over future intents.
   LostSuccess checks payload after the child transfer; SourceReady checks a
   premature ENOENT. No clock or changed acknowledgement cutoff. One positive
   loss, fixed aliases, one successful replay, two creates, no further peer joins.

   Code:
   src/fs/remote.ts RemoteWatch.peered 26ea5f8e
   src/fs/remote.ts RemoteWatch.mourn 4c782597
   src/fs/opfs.ts OpfsFs.creationOp 820cd43a
   src/fs/opfs.ts OpfsFs.peerOp 9589d3ac
   src/fs/opfs.ts OpfsFs.creationBlocked 58494b27
   src/fs/opfs.ts OpfsFs.orphans b644419f
   src/fs/opfs.ts OpfsFs.finishRenames a4267fac
   src/fs/opfs.ts OpfsFs.replayRecord cc79b787
   src/fs/opfs.ts OpfsFs.resolvedForms 157eef3c
   src/fs/orphan-pass.ts OrphanPass.blocked b063dc55
   src/fs/orphan-pass.ts OrphanPass.dispatch --------
   src/fs/orphan-pass.ts OrphanPass.end --------
*)
CONSTANTS FixJoin, FixIndex, FixWait, FixPair, FixAlias, FixScope, FixQueued
C == "crossing"
U == "unrelated"
Ops == {C,U}
VARIABLES peer, replay, queued, pc, operand, cell, answer
vars == <<peer,replay,queued,pc,operand,cell,answer>>
Init == /\ peer = "flushing" /\ replay = "none" /\ queued = FALSE
        /\ pc = [i \in Ops |-> "join"] /\ operand \in {"destination", "aliasSource"}
        /\ cell = "empty" /\ answer = "none"
Held == /\ peer = "flushing" /\ peer' = "held" /\ UNCHANGED <<replay,queued,pc,operand,cell,answer>>
Gone == /\ peer = "held" /\ peer' = "gone" /\ replay' = "scheduled"
        /\ UNCHANGED <<queued,pc,operand,cell,answer>>
BeginScan == /\ replay = "scheduled" /\ replay' = "scan"
             /\ UNCHANGED <<peer,queued,pc,operand,cell,answer>>
Joined(i) == /\ pc[i] = "join" /\ (~FixJoin \/ peer = "gone")
             /\ pc' = [pc EXCEPT ![i] = IF replay = "scheduled" THEN "beforeScan" ELSE "checking"]
             /\ UNCHANGED <<peer,replay,queued,operand,cell,answer>>
Queue == /\ replay = "active" /\ ~queued /\ queued' = TRUE
         /\ UNCHANGED <<peer,replay,pc,operand,cell,answer>>
Start == /\ replay = "scan" /\ replay' = "active"
         /\ UNCHANGED <<peer,queued,pc,operand,cell,answer>>
Move == /\ replay = "active" /\ cell' = "recovered" /\ replay' = "retiring"
        /\ UNCHANGED <<peer,queued,pc,operand,answer>>
Finish == /\ replay = "retiring" /\ replay' = "done" /\ UNCHANGED <<peer,queued,pc,operand,cell,answer>>
Resolve(i) == /\ pc[i] = "checking" /\ pc' = [pc EXCEPT ![i] = "checked"]
              /\ UNCHANGED <<peer,replay,queued,operand,cell,answer>>
Known == replay \in {"active","retiring"}
Touches(i) == (i = U /\ ~FixScope) \/ (i = C /\ IF operand = "destination" THEN FixPair ELSE FixAlias)
Admit(i) == /\ pc[i] = "checked" /\ (~FixIndex \/ replay # "scan")
            /\ (FixQueued \/ ~queued \/ ~Known) /\ (~FixWait \/ ~Known \/ ~Touches(i)) /\ pc' = [pc EXCEPT ![i] = "admitted"]
            /\ UNCHANGED <<peer,replay,queued,operand,cell,answer>>
Claim(i) == /\ pc[i] = "admitted" /\ pc' = [pc EXCEPT ![i] = "done"]
            /\ answer' = IF i = U THEN answer ELSE IF operand = "destination"
                         THEN IF cell = "empty" THEN "success" ELSE "EEXIST"
                         ELSE IF cell = "empty" THEN "ENOENT" ELSE "copied"
            /\ cell' = IF i = C /\ answer' = "success" THEN "arriving" ELSE cell
            /\ UNCHANGED <<peer,replay,queued,operand>>
Next == Held \/ Gone \/ BeginScan \/ Queue \/ Start \/ Move \/ Finish \/
        \E i \in Ops: Joined(i) \/ Resolve(i) \/ Admit(i) \/ Claim(i)
Spec == Init /\ [][Next]_vars
TypeOK == /\ replay \in {"none","scheduled","scan","active","retiring","done"}
          /\ pc \in [Ops -> {"join","beforeScan","checking","checked","admitted","done"}]
          /\ cell \in {"empty","recovered","arriving"} /\ queued \in BOOLEAN
JoinedFirst == peer # "gone" => pc[C] = "join"
LostSuccess == answer = "success" => cell = "arriving"
SourceReady == answer # "ENOENT"
DisjointFree == Known /\ ~queued /\ pc[U] = "checked" => ENABLED Admit(U)
QueueFree == Known /\ queued /\ pc[U] = "checked" => ENABLED Admit(U)
====
