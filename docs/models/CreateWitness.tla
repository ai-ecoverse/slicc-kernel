---- MODULE CreateWitness ----
(* The storage result of one exclusive regular-file create on a root with
   cooperating creators, not a guest open. One requested or ordinary create,
   one competing child, one possible id binder, and an initially empty name.
   Claim: createInParent/creating checks vacancy and captures the child. A
   prior competitor wins with EEXIST. The model assumes the root's existing
   creation admission; it does not turn portable getFileHandle(create) into
   an atomic claim against an independent host writer.
   Bind: an ordinary file-id assignment can precede our metadata transaction.
   Stamp: stampNew updates owner/mode and selects the id in one MetaStore.update.
   A vacated id is not the new file's id. An ordinary create requests no id.
   Publish: touchCreated, then return the saved handle and committed id; no
   new lookup. The name can already refer to a different file. Fail/Abandon:
   a rejected stamp or loss of the request gives no result, not a promise
   that storage was rolled back. Peer replacement before stamp, replay and
   independent physical changes are not modeled. Neither this model nor
   RemoteWatch.HeldKept covers a remover beating a new file's unacknowledged
   hold announcement. This operation installs no fd, grant, or hold.
   Code:
     src/fs/opfs.ts OpfsFs.createExclusive b4faa577
     src/fs/opfs.ts OpfsFs.createInParent 6494e5ca
     src/fs/opfs.ts OpfsFs.creating 45b3dfbd
     src/fs/opfs.ts OpfsFs.prepareCreation e7933717
     src/fs/opfs.ts OpfsFs.stampNew 051632ee
*)
CONSTANTS FixClaim, FixCommit, FixHandle, FixStamp
VARIABLES phase, name, opt, row, acquired, committed, result
vars == <<phase,name,opt,row,acquired,committed,result>>
None == "none"
Empty == <<None,None>>
Init == /\ phase = "start" /\ name = None /\ opt \in BOOLEAN
        /\ row \in {None,"vacated"} /\ acquired = None /\ committed = None /\ result = Empty
Peer == /\ phase \in {"start","stamped"} /\ name # "peer"
        /\ name' = "peer" /\ row' = "peerId"
        /\ UNCHANGED <<phase,opt,acquired,committed,result>>
Claim == /\ phase = "start"
         /\ phase' = IF FixClaim /\ name # None THEN "failed" ELSE "claimed"
         /\ name' = IF name = None THEN "ours" ELSE name
         /\ acquired' = IF phase' = "claimed" THEN name' ELSE None
         /\ UNCHANGED <<opt,row,committed,result>>
Bind == /\ phase = "claimed" /\ row \in {None,"vacated"}
        /\ row' = "boundId" /\ UNCHANGED <<phase,name,opt,acquired,committed,result>>
Stamp == /\ phase = "claimed" /\ phase' = "stamped"
         /\ row' = IF opt /\ row \in {None,"vacated"} THEN "newId" ELSE row
         /\ committed' = IF opt THEN row' ELSE None
         /\ UNCHANGED <<name,opt,acquired,result>>
Publish == /\ (phase = "stamped" \/ (phase = "claimed" /\ ~FixCommit))
           /\ phase' = "done"
           /\ result' = IF opt THEN <<IF FixHandle THEN acquired ELSE name,
                                      IF FixStamp THEN committed ELSE "newId">> ELSE Empty
           /\ UNCHANGED <<name,opt,row,acquired,committed>>
Fail == /\ phase \in {"claimed","stamped"} /\ phase' = "failed"
        /\ UNCHANGED <<name,opt,row,acquired,committed,result>>
Next == Claim \/ Peer \/ Bind \/ Stamp \/ Publish \/ Fail
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"start","claimed","stamped","done","failed"}
          /\ name \in {None,"ours","peer"} /\ acquired \in {None,"ours","peer"} /\ opt \in BOOLEAN
          /\ row \in {None,"vacated","newId","boundId","peerId"}
          /\ committed \in {None,"newId","boundId","peerId"}
          /\ result \in {None,"ours","peer"} \X {None,"newId","boundId","peerId"}
OnlyOnSuccess == (~opt \/ phase # "done") => result = Empty
ClaimedChild == (opt /\ phase = "done") => result[1] = "ours"
CommittedId == (opt /\ phase = "done") => (committed # None /\ result[2] = committed)
====
