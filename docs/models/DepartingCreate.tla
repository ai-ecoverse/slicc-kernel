---- MODULE DepartingCreate ----
(* A join-first exclusive copy on a shared-capable root. The confirmed last
   peer departs while its flush is outstanding. The mover left a known intent
   and one child still at the source. The recovery below succeeds; this is not
   a test of who owns the intent or of retry policy after a failed recovery.
   The second creator is disjoint. One optional older orphan pass is serving
   unrelated work; classification of the queued pass need not await that work.

   Gone releases the flush (RemoteWatch.mourn) and schedules orphans. Joined
   returns from peered, before any admission. Preview is a queued pass's optional
   read-ahead. It is a scheduling hint only: Refresh discards it when the real
   scan starts; Index publishes the existing finishRenames selection. This bound
   has one eligible, unchanged intent. Start and Move are its lock-protected replay, not
   effects of an empty census. Finish removes that intent from the index.
   Resolve represents the yielding resolvedForms of the copy operands. Admit
   rechecks the index/current replay after resolution and before registration.
   Claim copies into a vacant destination or reads a source through an alias;
   the ordinary operation decides the outcome, and still checks for EEXIST.
   DisjointFree excludes waiting for an unrelated child transfer. IndexFree
   excludes waiting for a previous unrelated pass to finish just to learn scope.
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
   src/fs/orphan-pass.ts OrphanPass.start 6e7d5143
   src/fs/orphan-pass.ts OrphanPass.index 3b919e77
   src/fs/orphan-pass.ts OrphanPass.finished 20bc6c4d
*)
CONSTANTS FixJoin, FixIndex, FixWait, FixPair, FixAlias, FixScope, FixAhead
C == "crossing"
U == "unrelated"
Ops == {C,U}
VARIABLES peer, replay, older, pc, operand, cell, answer
vars == <<peer,replay,older,pc,operand,cell,answer>>
Init == /\ peer = "flushing" /\ replay = "none" /\ older \in BOOLEAN
        /\ pc = [i \in Ops |-> "join"] /\ operand \in {"destination", "aliasSource"}
        /\ cell = "empty" /\ answer = "none"
Gone == /\ peer = "flushing" /\ peer' = "gone" /\ replay' = "scan"
        /\ UNCHANGED <<older,pc,operand,cell,answer>>
Joined(i) == /\ pc[i] = "join" /\ (~FixJoin \/ peer = "gone")
             /\ pc' = [pc EXCEPT ![i] = "checking"] /\ UNCHANGED <<peer,replay,older,operand,cell,answer>>
ReleaseOlder == /\ older /\ older' = FALSE /\ UNCHANGED <<peer,replay,pc,operand,cell,answer>>
Preview == /\ replay = "scan" /\ older /\ FixAhead /\ replay' = "preview"
           /\ UNCHANGED <<peer,older,pc,operand,cell,answer>>
Refresh == /\ replay = "preview" /\ ~older /\ replay' = "scan"
           /\ UNCHANGED <<peer,older,pc,operand,cell,answer>>
Index == /\ replay = "scan" /\ ~older /\ replay' = "indexed"
         /\ UNCHANGED <<peer,older,pc,operand,cell,answer>>
Start == /\ replay = "indexed" /\ ~older /\ replay' = "active"
         /\ UNCHANGED <<peer,older,pc,operand,cell,answer>>
Move == /\ replay = "active" /\ cell' = "recovered" /\ replay' = "retiring"
        /\ UNCHANGED <<peer,older,pc,operand,answer>>
Finish == /\ replay = "retiring" /\ replay' = "done" /\ UNCHANGED <<peer,older,pc,operand,cell,answer>>
Resolve(i) == /\ pc[i] = "checking" /\ pc' = [pc EXCEPT ![i] = "checked"]
              /\ UNCHANGED <<peer,replay,older,operand,cell,answer>>
Known == replay \in {"preview","indexed","active","retiring"}
Touches(i) == (i = U /\ ~FixScope) \/ (i = C /\ IF operand = "destination" THEN FixPair ELSE FixAlias)
Admit(i) == /\ pc[i] = "checked" /\ (~FixIndex \/ replay # "scan")
            /\ (~FixWait \/ ~Known \/ ~Touches(i)) /\ pc' = [pc EXCEPT ![i] = "admitted"]
            /\ UNCHANGED <<peer,replay,older,operand,cell,answer>>
Claim(i) == /\ pc[i] = "admitted" /\ pc' = [pc EXCEPT ![i] = "done"]
            /\ answer' = IF i = U THEN answer ELSE IF operand = "destination"
                         THEN IF cell = "empty" THEN "success" ELSE "EEXIST"
                         ELSE IF cell = "empty" THEN "ENOENT" ELSE "copied"
            /\ cell' = IF i = C /\ answer' = "success" THEN "arriving" ELSE cell
            /\ UNCHANGED <<peer,replay,older,operand>>
Next == Gone \/ ReleaseOlder \/ Preview \/ Refresh \/ Index \/ Start \/ Move \/ Finish \/
        \E i \in Ops: Joined(i) \/ Resolve(i) \/ Admit(i) \/ Claim(i)
Spec == Init /\ [][Next]_vars
TypeOK == /\ replay \in {"none","scan","preview","indexed","active","retiring","done"}
          /\ pc \in [Ops -> {"join","checking","checked","admitted","done"}]
          /\ cell \in {"empty","recovered","arriving"} /\ older \in BOOLEAN
JoinedFirst == peer = "flushing" => pc[C] = "join"
LostSuccess == answer = "success" => cell = "arriving"
SourceReady == answer # "ENOENT"
DisjointFree == Known /\ pc[U] = "checked" => ENABLED Admit(U)
IndexFree == replay = "scan" /\ pc[U] = "checked" => (ENABLED Index \/ ENABLED Preview)
====
