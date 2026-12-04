---- MODULE DepartingCreate ----
(* A join-first exclusive copy on a shared-capable root. The confirmed last
   peer departs while its flush is outstanding. The mover left a known intent
   and one child still at the source. The recovery below succeeds; this is not
   a test of who owns the intent or of retry policy after a failed recovery.
   The second creator is disjoint. A later pass merely queued behind the running
   one does not gate it. The initial running pass may instead be completely
   unrelated (other): it selected A while B's lock was held. Gone then schedules
   the matching B scan behind A. FinishOther releases A; it does not authorize B.

   Held is the mourner observing the peer's alive lock held, not pending. Gone
   is the subsequent grant: mourn marks that tab departed, clears the flush
   and calls gone. A prune may also schedule a scan but is reversible; it is
   NOT Gone. Neither silence nor a pending-only or missing lock proves death
   (see RemoteWatchLegacy). BeginScan is the separate start of the scheduled
   pass. Joined returns from peered before admission. Admit records the actual
   pass state even if the copy wins before the matching scan starts. It can
   return successfully then be overwritten; this case runs through Claim and
   Move, rather than being parked in an unmodeled state. Start selects the ordinary
   eligible records and dispatches this record; with one record there is no
   await between selection and dispatch. Move is the actual lock-protected
   transfer, not an effect of an empty census. Finish releases the wait.
   Resolve represents the yielding resolvedForms of the copy operands. Admit
   rechecks the index/current replay after resolution and before registration.
   Claim copies into a vacant destination or reads a source through an alias;
   the ordinary operation decides the outcome, and still checks for EEXIST.
   DisjointFree excludes waiting for an unrelated transfer and QueueFree for
   an unstarted queued scan. There is no look-ahead over future intents.
   With AllowFuture off, a caller leaves its join only after the matching scan
   starts; LostSuccess and SourceReady are unchanged. BrokenFuture instead
   admits the earlier schedule (A running, B queued) with ALL fixes on and
   checks the SAME LostSuccess. B can undo a returned copy. This is a residual,
   not an acceptable outcome promised by the filesystem. No clock or changed acknowledgement
   cutoff. One positive loss, fixed aliases, two creates, no further peers.

   Code:
   src/fs/remote.ts RemoteWatch.peered 26ea5f8e
   src/fs/remote.ts RemoteWatch.mourn e9ca0065
   src/fs/opfs.ts OpfsFs.creationOp 820cd43a
   src/fs/opfs.ts OpfsFs.peerOp 9589d3ac
   src/fs/opfs.ts OpfsFs.creationBlocked 67d602c9
   src/fs/opfs.ts OpfsFs.orphans 5b642d37
   src/fs/opfs.ts OpfsFs.finishRenames 15b6ed10
   src/fs/opfs.ts OpfsFs.replayRecord cc79b787
   src/fs/opfs.ts OpfsFs.resolvedForms 157eef3c
   src/fs/orphan-pass.ts OrphanPass.blocked b3d51375
   src/fs/orphan-pass.ts OrphanPass.dispatch a1cfb7bc
   src/fs/orphan-pass.ts OrphanPass.end 64dce890
*)
CONSTANTS FixJoin, FixIndex, FixWait, FixPair, FixAlias, FixScope, FixQueued, AllowFuture
C == "crossing"
U == "unrelated"
Ops == {C,U}
VARIABLES peer, replay, queued, pc, operand, cell, answer, window
vars == <<peer,replay,queued,pc,operand,cell,answer,window>>
Init == /\ peer = "flushing" /\ replay \in (IF AllowFuture THEN {"none","other"} ELSE {"none"}) /\ queued = FALSE /\ window = "notAdmitted"
        /\ pc = [i \in Ops |-> "join"] /\ operand \in {"destination", "aliasSource"}
        /\ cell = "empty" /\ answer = "none"
Held == /\ peer = "flushing" /\ peer' = "held" /\ UNCHANGED <<replay,queued,pc,operand,cell,answer>>
Gone == /\ peer = "held" /\ peer' = "gone"
        /\ replay' = IF replay = "other" THEN "other" ELSE "scheduled"
        /\ queued' = (replay = "other") /\ UNCHANGED <<pc,operand,cell,answer>>
FinishOther == /\ peer = "gone" /\ replay = "other" /\ queued
               /\ replay' = "scheduled" /\ queued' = FALSE /\ UNCHANGED <<peer,pc,operand,cell,answer>>
BeginScan == /\ replay = "scheduled" /\ replay' = "scan"
             /\ UNCHANGED <<peer,queued,pc,operand,cell,answer>>
Joined(i) == /\ pc[i] = "join" /\ (~FixJoin \/ peer = "gone") /\ (AllowFuture \/ replay # "scheduled")
             /\ pc' = [pc EXCEPT ![i] = "checking"]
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
Later == queued /\ (Known \/ replay = "other")
Touches(i) == (i = U /\ ~FixScope) \/ (i = C /\ IF operand = "destination" THEN FixPair ELSE FixAlias)
Admit(i) == /\ pc[i] = "checked" /\ (~FixIndex \/ replay # "scan")
            /\ (FixQueued \/ ~Later) /\ (~FixWait \/ ~Known \/ ~Touches(i)) /\ pc' = [pc EXCEPT ![i] = "admitted"]
            /\ window' = IF i = C THEN replay ELSE window
            /\ UNCHANGED <<peer,replay,queued,operand,cell,answer>>
Claim(i) == /\ pc[i] = "admitted" /\ pc' = [pc EXCEPT ![i] = "done"]
            /\ answer' = IF i = U THEN answer ELSE IF operand = "destination"
                         THEN IF cell = "empty" THEN "success" ELSE "EEXIST"
                         ELSE IF cell = "empty" THEN "ENOENT" ELSE "copied"
            /\ cell' = IF i = C /\ answer' = "success" THEN "arriving" ELSE cell
            /\ UNCHANGED <<peer,replay,queued,operand>>
Ordinary == Held \/ Gone \/ FinishOther \/ BeginScan \/ Queue \/ Start \/ Move \/ Finish \/
            \E i \in Ops: Joined(i) \/ Resolve(i) \/ Claim(i)
Next == (Ordinary /\ UNCHANGED window) \/ \E i \in Ops: Admit(i)
Spec == Init /\ [][Next]_vars
TypeOK == /\ replay \in {"none","other","scheduled","scan","active","retiring","done"}
          /\ pc \in [Ops -> {"join","checking","checked","admitted","done"}]
          /\ window \in {"notAdmitted","none","other","scheduled","scan","active","retiring","done"}
          /\ cell \in {"empty","recovered","arriving"} /\ queued \in BOOLEAN
FutureCase == operand = "destination" /\ window \in {"notAdmitted","other"}
              /\ (replay # "other" => pc[C] = "done")
JoinedFirst == peer # "gone" => pc[C] = "join"
LostSuccess == answer = "success" => cell = "arriving"
SourceReady == answer # "ENOENT"
DisjointFree == Known /\ ~queued /\ pc[U] = "checked" => ENABLED Admit(U)
QueueFree == Later /\ pc[U] = "checked" => ENABLED Admit(U)
====
