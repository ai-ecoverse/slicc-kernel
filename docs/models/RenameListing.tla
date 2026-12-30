---- MODULE RenameListing ----
(* A copy-based directory rename on an OPFS root with a dirs channel, against listings of its tree.
   One crossing listing c lists a directory under the moving tree or a parent of it; one listing u
   lists a directory elsewhere. The rename R moves K children one by one. A peer tab P may rename a
   tree that c lists and that touches R's: c waits for it among peers, R's admission waits for it,
   and P waits for this tab's acknowledgement, which waits for c once it is in flight and for R's
   own call until R releases it.

   Check: settledRename tests the name and resolved parent. A final alias can hide the crossing.
   Admit: admittedListing's continuation, with no await after Check: it checks busyAt again and
   registers c in listings and snapshots renamingDirs for its own lookups, its older renames.
   Settle: peerOp waits in peerSettled while P's move is known, then inPeers adds c to inflight.
   Joined creates additionally check orphan work (DepartingCreate); a listing does not.
   Resolve: walkLink may look up an intermediate directory for '..'. A final symlink redirects to
   the tree in locatedAlong; located only notes on a failure that a link was followed, and throws
   the same error on. If either reaches an earlier, unfinished rename, Yield unwinds the peer
   call; Leave drops the listing before waiting outside admission. Retry checks the original path after R.
   Enumerate reads the directory; a younger rename cannot make an earlier listing yield.
   Finish/Fail: the finally of admittedListing removes c from listings; peerOp's done drops inflight.
   RRegister: moveTo adds its barrier to renamingDirs; R's own call stays in inflight.
   RRelease: call.release() before admitted. RSnapshot/RDrained: listingsDrained takes the
   registered listings that cross R and waits for each to leave. RAdmit: admitted takes the rename
   lock once P is not moving and place starts. RMove: one child moves. RDone/RFail: the finally
   removes the barrier; RFail is a failure of place before its first move (an intent write).
   PStart: heardRename notes P's move. PAck: heardRename returns once no inflight op of this tab
   near P remains, R's call included. PDone: P's move ends.

   Whole: c never returns a listing with some children moved and some not. UnrelatedFree: R never
   waits for u. RenameProgress, ListingProgress and PeerProgress: a started rename, listing and
   peer rename end. Weak fairness for the kernel steps of R, c and P; none for u once it registered,
   which may never finish, and none for starting or for Fail. No deadline is modelled: a stuck
   acknowledgement would end in EBUSY after RENAME_ACK_MAX_MS in the code.
   FixRecheck off registers c without checking the barriers again. FixDrain off moves without
   waiting for listings. FixScope off waits for every registered listing. FixOlder off lets c's
   lookups wait for every barrier. FixRelease off leaves a failed listing registered. FixCallFirst
   off drains before releasing R's call. FixOrder off keeps a younger listing admitted while it
   waits for R. FixTarget off omits the check at the final redirect. Each Broken config disables one fix.
   Bounds: K = 2 children, one rename, one peer rename, one listing of each kind. Replay barriers,
   copyFile destinations, iterators that read the directory in batches and a failure mid-move are
   not modelled.

   Code:
   src/fs/opfs.ts crosses 72e72e4d
   src/fs/opfs.ts OpfsFs.settledRename d3487e73
   src/fs/opfs.ts OpfsFs.admittedListing e40bf981
   src/fs/opfs.ts OpfsFs.listed 659a9888
   src/fs/opfs.ts OpfsFs.busyAt 0662ae12
   src/fs/opfs.ts OpfsFs.renameAt 9ce55d26
   src/fs/opfs.ts OpfsFs.checkListingTarget e59c2d8a
   src/fs/opfs.ts OpfsFs.listingsDrained c908cd28
   src/fs/opfs.ts OpfsFs.moveTo 62433cd6
   src/fs/opfs.ts OpfsFs.admitted 9e5e5af9
   src/fs/opfs.ts OpfsFs.peerOp 9589d3ac
   src/fs/opfs.ts OpfsFs.inPeers d18200d0
   src/fs/opfs.ts OpfsFs.heardRename 1e97a008
   src/fs/opfs.ts OpfsFs.listing 911c8b3b
   src/fs/opfs.ts OpfsFs.located 77fde2ee
   src/fs/opfs.ts OpfsFs.locatedAlong 1bef11c5
*)
EXTENDS Naturals
CONSTANTS K, Peer, FixRecheck, FixDrain, FixScope, FixOlder, FixRelease, FixCallFirst, FixOrder, FixTarget
VARIABLES reader, walk, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer
vars == <<reader, walk, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>
Readers == {"c", "u"}
Crossing == {"c"}
Paths == {"direct", "walk", "alias", "aliasWalk"}
Alias(r) == walk[r] \in {"alias", "aliasWalk"}
Named(r) == r \in Crossing /\ ~Alias(r)

Init == /\ reader = [r \in Readers |-> "idle"] /\ walk = [r \in Readers |-> "direct"] /\ listed = [r \in Readers |-> FALSE]
        /\ older = [r \in Readers |-> FALSE] /\ inflight = FALSE
        /\ result = "none" /\ ren = "idle" /\ barrier = FALSE /\ callHeld = FALSE
        /\ waitset = {} /\ moved = 0 /\ peer = "idle"

Start(r, w) == /\ reader[r] = "idle" /\ reader' = [reader EXCEPT ![r] = "checking"]
               /\ walk' = [walk EXCEPT ![r] = w]
               /\ UNCHANGED <<listed, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>

Check(r) == /\ reader[r] = "checking" /\ (Named(r) => ~barrier)
            /\ reader' = [reader EXCEPT ![r] = "checked"]
            /\ UNCHANGED <<walk, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>

Admit(r) == /\ reader[r] = "checked"
            /\ IF FixRecheck /\ Named(r) /\ barrier
               THEN /\ reader' = [reader EXCEPT ![r] = "checking"]
                    /\ UNCHANGED <<walk, listed, older>>
               ELSE /\ reader' = [reader EXCEPT ![r] = IF Peer /\ r \in Crossing THEN "settling" ELSE "resolving"]
                    /\ listed' = [listed EXCEPT ![r] = TRUE]
                    /\ older' = [older EXCEPT ![r] = barrier]
            /\ UNCHANGED <<walk, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>

Settle == /\ reader["c"] = "settling" /\ peer \notin {"announced", "moving"}
          /\ reader' = [reader EXCEPT !["c"] = "resolving"] /\ inflight' = TRUE
          /\ UNCHANGED <<walk, listed, older, result, ren, barrier, callHeld, waitset, moved, peer>>

ReachesOlder(r) == r \in Crossing /\ older[r] /\ barrier /\
                   (walk[r] \in {"walk", "aliasWalk"} \/ (Alias(r) /\ FixTarget))

Yield(r) == /\ reader[r] = "resolving" /\ ReachesOlder(r) /\ FixOrder
            /\ reader' = [reader EXCEPT ![r] = "leaving"] /\ inflight' = (inflight /\ r \notin Crossing)
            /\ UNCHANGED <<walk, listed, older, result, ren, barrier, callHeld, waitset, moved, peer>>
Leave(r) == /\ reader[r] = "leaving" /\ listed' = [listed EXCEPT ![r] = FALSE]
            /\ reader' = [reader EXCEPT ![r] = "waiting"]
            /\ UNCHANGED <<walk, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>
Retry(r) == /\ reader[r] = "waiting" /\ ~barrier
            /\ reader' = [reader EXCEPT ![r] = "checking"]
            /\ UNCHANGED <<walk, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>

Resolve(r) == /\ reader[r] = "resolving" /\ ~ReachesOlder(r)
              /\ ~(walk[r] \in {"walk", "aliasWalk"} /\ r \in Crossing /\ barrier /\ ~FixOlder)
              /\ reader' = [reader EXCEPT ![r] = "enumerating"]
              /\ UNCHANGED <<walk, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved, peer>>

Enumerate(r) == /\ reader[r] = "enumerating"
                /\ reader' = [reader EXCEPT ![r] = "listed"]
                /\ result' = IF r \notin Crossing THEN result
                             ELSE IF moved = 0 THEN "before" ELSE IF moved = K THEN "after" ELSE "mixed"
                /\ UNCHANGED <<walk, listed, older, inflight, ren, barrier, callHeld, waitset, moved, peer>>

Finish(r) == /\ reader[r] = "listed"
             /\ reader' = [reader EXCEPT ![r] = "done"] /\ listed' = [listed EXCEPT ![r] = FALSE]
             /\ inflight' = (inflight /\ r \notin Crossing)
             /\ UNCHANGED <<walk, older, result, ren, barrier, callHeld, waitset, moved, peer>>

Fail(r) == /\ reader[r] \in {"resolving", "enumerating"}
           /\ reader' = [reader EXCEPT ![r] = "done"]
           /\ listed' = [listed EXCEPT ![r] = listed[r] /\ ~FixRelease]
           /\ inflight' = (inflight /\ r \notin Crossing)
           /\ result' = IF r \in Crossing THEN "error" ELSE result
           /\ UNCHANGED <<walk, older, ren, barrier, callHeld, waitset, moved, peer>>

RRegister == /\ ren = "idle" /\ ren' = "barrier" /\ barrier' = TRUE /\ callHeld' = Peer
             /\ UNCHANGED <<walk, reader, listed, older, inflight, result, waitset, moved, peer>>

RRelease == /\ callHeld /\ ren = IF FixCallFirst THEN "barrier" ELSE "drained"
            /\ callHeld' = FALSE
            /\ UNCHANGED <<walk, reader, listed, older, inflight, result, ren, barrier, waitset, moved, peer>>

RSnapshot == /\ ren = "barrier" /\ (FixCallFirst => ~callHeld)
             /\ ren' = "draining"
             /\ waitset' = IF FixDrain
                           THEN {r \in Readers : listed[r] /\ (r \in Crossing \/ ~FixScope)}
                           ELSE {}
             /\ UNCHANGED <<walk, reader, listed, older, inflight, result, barrier, callHeld, moved, peer>>

RDrained == /\ ren = "draining" /\ \A r \in waitset : ~listed[r]
            /\ ren' = "drained" /\ waitset' = {}
            /\ UNCHANGED <<walk, reader, listed, older, inflight, result, barrier, callHeld, moved, peer>>

RAdmit == /\ ren = "drained" /\ ~callHeld /\ peer \notin {"announced", "moving"}
          /\ ren' = "moving"
          /\ UNCHANGED <<walk, reader, listed, older, inflight, result, barrier, callHeld, waitset, moved, peer>>

RMove == /\ ren = "moving" /\ moved < K /\ moved' = moved + 1
         /\ UNCHANGED <<walk, reader, listed, older, inflight, result, ren, barrier, callHeld, waitset, peer>>

RDone == /\ ren = "moving" /\ moved = K /\ ren' = "done" /\ barrier' = FALSE
         /\ UNCHANGED <<walk, reader, listed, older, inflight, result, callHeld, waitset, moved, peer>>

RFail == /\ ren = "moving" /\ moved = 0 /\ ren' = "failed" /\ barrier' = FALSE
         /\ UNCHANGED <<walk, reader, listed, older, inflight, result, callHeld, waitset, moved, peer>>

PStart == /\ Peer /\ peer = "idle" /\ peer' = "announced"
          /\ UNCHANGED <<walk, reader, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved>>

PAck == /\ peer = "announced" /\ ~inflight /\ ~callHeld /\ peer' = "moving"
        /\ UNCHANGED <<walk, reader, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved>>

PDone == /\ peer = "moving" /\ peer' = "done"
         /\ UNCHANGED <<walk, reader, listed, older, inflight, result, ren, barrier, callHeld, waitset, moved>>

CrossingStep == Check("c") \/ Admit("c") \/ Settle \/ Yield("c") \/ Leave("c") \/ Retry("c") \/ Resolve("c") \/ Enumerate("c") \/ Finish("c")
OtherAdmission == Check("u") \/ Admit("u")
OtherListing == Resolve("u") \/ Enumerate("u") \/ Finish("u")
RenameStep == RRelease \/ RSnapshot \/ RDrained \/ RAdmit \/ RMove \/ RDone
PeerStep == PAck \/ PDone
Next == \/ \E r \in Readers : Fail(r) \/ \E w \in (IF r \in Crossing THEN Paths ELSE {"direct"}) : Start(r, w)
        \/ CrossingStep \/ OtherAdmission \/ OtherListing
        \/ RRegister \/ RenameStep \/ RFail \/ PStart \/ PeerStep
Spec == Init /\ [][Next]_vars /\ WF_vars(CrossingStep) /\ WF_vars(OtherAdmission)
        /\ WF_vars(RenameStep) /\ WF_vars(PeerStep)

TypeOK == /\ reader \in [Readers -> {"idle", "checking", "checked", "settling", "resolving", "leaving", "waiting", "enumerating", "listed", "done"}]
          /\ walk \in [Readers -> Paths] /\ listed \in [Readers -> BOOLEAN] /\ older \in [Readers -> BOOLEAN]
          /\ inflight \in BOOLEAN /\ result \in {"none", "before", "after", "mixed", "error"}
          /\ ren \in {"idle", "barrier", "draining", "drained", "moving", "done", "failed"}
          /\ barrier \in BOOLEAN /\ callHeld \in BOOLEAN /\ waitset \subseteq Readers
          /\ moved \in 0..K /\ peer \in {"idle", "announced", "moving", "done"}
Whole == result # "mixed"
UnrelatedFree == "u" \notin waitset
FinalLinkWalk == reader["c"] = "idle" \/ walk["c"] = "aliasWalk"
RenameProgress == (ren # "idle") ~> (ren \in {"done", "failed"})
ListingProgress == (reader["c"] # "idle") ~> (reader["c"] = "done")
PeerProgress == (peer = "announced") ~> (peer = "done")
====
