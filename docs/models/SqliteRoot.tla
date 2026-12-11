---- MODULE SqliteRoot ----
(* The SQLite root of a Cloudflare Durable Object and its write-behind: Files in
   src/cloudflare/sqlite-root.ts (the in-memory overlay of nodes and chunks, the writables with
   their staged and spilled chunks, the claims of exclusive creates), SqlStore in
   src/cloudflare/sqlite-store.ts (the dirty count, the timer, the flush and its transaction),
   SqliteMeta in src/cloudflare/sqlite-meta.ts (the metadata overlay, flushed in the same
   transaction), and the durability points of createCloudflareKernel in src/cloudflare.ts, with
   flushOf and settled in src/cloudflare/durable.ts.

   The Durable Object is one thread. Every method of the root runs synchronously from its call to
   its return (an async method with no await inside), so each is one step here, and steps
   interleave between calls and at the timer. A step's SQL failures are chosen in the step, up to
   Faults in all. The tables (dNode, dChunk, dStaged, dRetained, metaDur) are what survives an
   unclean stop; everything else is memory.

     Open        SqliteFileHandle.createWritable: Files.open (newWriter), keepExistingData or not
     Write       a whole chunk of the writable's write: Files.write (stage), then Files.spill when
                 the staged bytes of all writables reach STAGED_BYTES: one transaction writing
                 every registered writable's staged chunks to slicc_staged, which may throw
                 (the write then rejects with its chunk staged). Here any write may spill.
     Truncate    Files.truncate to a whole number of chunks (unstage; the rows stay)
     Close       the writable's close, Files.commit, one of:
       Retry        a close after an earlier one landed (ended 'close'): settle, discard
       RemovedClose the file is gone: with FixRemoved (2fe3f3a2) NotFoundError after discard;
                    without it, as before, the close returns without landing
       Land         Files.land: preserve (the old bytes of the chunks it changes, staged into
                    every other open writable of the file), cutChunks to the writable's visible
                    end, setChunk of its staged chunks, update of the size; with spilled chunks,
                    landSpilled: SqlStore.flush(extra), one transaction of the whole overlay and
                    the copy of the writable's slicc_staged rows into slicc_chunks. FixCurrent
                    (39611334) copies only the chunks still spilled. If that flush throws,
                    FixUndo (d448350f) puts the overlay and staged chunks back as they were
                    (landing), FixErrored (7c73f285) leaves the writable 'error'. Then settle and
                    Files.discard (the DELETE of the writable's rows, when it parked any, may
                    throw: the close rejects and the writable stays registered, ended 'close')
     Abort       Files.abandon: discard, then a deferred claim discard once no writable is left.
                 FixPending (202ae4dd) deregisters the writable only after its rows are deleted.
     Create      getFileHandle with create, or createExclusiveChild (a claim)
     Discard     discardEmptyClaim: Files.unclaim, which with FixClaimWriters (86f688d2) defers
                 while a writable of the file is registered (Files.claims)
     Remove      removeEntry: Files.removeTree (the node and all its chunks)
     Move        SqliteFileHandle.move, over a file at the target name too
     Export      getUniqueId (Files.retainId) and a metadata write recording the identity, as
                 OpfsFs's rename cleanup records it (one SqliteMeta.write)
     Tick        the write-behind timer (SqlStore.tick): a flush of the overlay; on failure the
                 flush schedules its retry with backoff (SqlStore.retry)
     Point       a flush outside the timer: sqliteFlush at a durability point (the end of run(),
                 writeFile(), chmod(), a terminal's exit, a client reply (settled), fsync and
                 fdatasync (the durable hook)), and the flushes of updateDurably, moveIfVacant,
                 reserveDirectoryId, configure and of settle past maxBytes or maxEntries (a step
                 then a Point). SqlStore.flush clears the timer before the transaction; with
                 FixSchedule a failed flush schedules its retry (SqlStore.retry, from 2 idleMs,
                 or 2 x 50 ms when idleMs is 0, doubling up to RETRY_MAX_MS), without it, as
                 before, nothing. A failed Point rejects its call with EIO
                 (createCloudflareKernel's flush). A client reply whose flush fails: with
                 FixReply, settled posts an EIO error in place of a result (an error reply is
                 posted as it is); without it, as before, postMessage throws and the reply is
                 never posted. DirectFaults lets these fail.
     Restart     an unclean stop at any step and the next start: memory is gone, Files'
                 constructor deletes slicc_staged and takes nextNode past the largest node and
                 the retained identity

   Timing: the overlay is flushed by the timer within maxMs (1 s) of its first change, or idleMs
   (50 ms) after its last, as SqlStore.tick reschedules itself; that is taken as given, so the
   model only asks that a timer is pending while the overlay is dirty (Scheduled), and a timer
   fires at any later step. A Durable Object with a pending timer is assumed not to be evicted
   before it fires; eviction or a crash is a Restart. A step's statements outside a transaction
   touch only slicc_staged and counters, so a stop inside a step is a stop before or after it
   (on a Durable Object a step's writes are committed together at its end).

   Promises, pinned to the code:
     MemWhole     the tree in memory is the one the calls that returned made: each file holds what
                  its last landed writable held when it was opened, plus its writes and
                  truncations (a writable is a snapshot: the last close wins, as in OPFS)
     Tidy         no chunk past a file's end, so a later regrowth reads zeros (#2404)
     DurWhole     what survives an unclean stop is the whole tree as it was at the last
                  successful flush; so a durability point whose flush returned makes every
                  earlier write durable, and a stop loses at most what came after the last flush
     DurTidy      no surviving chunk past a file's end or of a removed file
     Unique       no two files have one name, in memory or in the tables
     Counted      a change to an overlay is counted dirty, so a flush never skips it
     CloseLanded  a close that returns has landed the writable's bytes at its file, so a removed
                  file is never brought back by a late close and its bytes reach no name
     ClaimInUse   a claim's discard never removes a file a writable has open (#2363)
     Pending      a deferred claim discard waits only while a writable of the file is registered
     Retained     an identity handed out and recorded is never given to another node, also after
                  a restart (87068adf, 21abcc5d)
     Scheduled    a dirty overlay always has a timer pending, so it is flushed within maxMs while
                  storage works, and retried with backoff while it fails
     Answered     a client reply is always posted, never a result whose flush failed
   A writable's close lands all its bytes or leaves the file's old contents, and a failed close
   never lands half: MemWhole and DurWhole after every step, with landSpilled's flush failing.

   Bounds and what is left out: one directory (the root) and two names; files of up to two whole
   chunks, whose values are the number of the write that made them (1 and 2 the file's old
   contents, 0 zeros); one or two writables; partial-chunk writes, versions and modification
   times, directories, copyFileExclusive, prepareExclusiveDirectory and the Workspace driver are
   not modelled. The metadata overlay is modelled only as the identities it records. A pass
   assumes every caller of the root runs the current kernel protocol. Rows and their order inside
   one transaction are the code's (flushInto, then extra).

   FixSchedule and FixReply are on in every must-hold configuration; BrokenSchedule and
   BrokenReply are the code before each.
   FixErrored's guard is subsumed by FixUndo: without it a retried close lands again, now whole.

   Code (compared with this model; `npm run models -- --stamp SqliteRoot` after comparing again):
     src/cloudflare/sqlite-store.ts SqlStore.changed c14f5b97
     src/cloudflare/sqlite-store.ts SqlStore.batch 4a55e9eb
     src/cloudflare/sqlite-store.ts SqlStore.settle 7eaf8b24
     src/cloudflare/sqlite-store.ts SqlStore.schedule 8ef31628
     src/cloudflare/sqlite-store.ts SqlStore.retry 4cdf9eed
     src/cloudflare/sqlite-store.ts SqlStore.tick b8b33d90
     src/cloudflare/sqlite-store.ts SqlStore.flush 8bb0d653
     src/cloudflare/sqlite-store.ts SqlStore.atomically 66d1db0f
     src/cloudflare/sqlite-store.ts sqliteFlush a9101419
     src/cloudflare/sqlite-root.ts Files.constructor cdac06ee
     src/cloudflare/sqlite-root.ts Files.retainId 509375d5
     src/cloudflare/sqlite-root.ts Files.node 0d56b0f6
     src/cloudflare/sqlite-root.ts Files.child 66a9e49a
     src/cloudflare/sqlite-root.ts Files.put 21c19625
     src/cloudflare/sqlite-root.ts Files.update 23612853
     src/cloudflare/sqlite-root.ts Files.create 0a97ba4e
     src/cloudflare/sqlite-root.ts Files.removeTree 972a6044
     src/cloudflare/sqlite-root.ts Files.place 844fc439
     src/cloudflare/sqlite-root.ts Files.setChunk a045fe36
     src/cloudflare/sqlite-root.ts Files.dropChunks eaae4363
     src/cloudflare/sqlite-root.ts Files.cutChunks bad95d1c
     src/cloudflare/sqlite-root.ts Files.chunkPart aba2dc57
     src/cloudflare/sqlite-root.ts Files.writer c2685364
     src/cloudflare/sqlite-root.ts Files.open 68f2cb25
     src/cloudflare/sqlite-root.ts Files.stage 5b87a15c
     src/cloudflare/sqlite-root.ts Files.unstage 775472fc
     src/cloudflare/sqlite-root.ts Files.spill 54802943
     src/cloudflare/sqlite-root.ts Files.write 0b406f23
     src/cloudflare/sqlite-root.ts Files.truncate ad9a389e
     src/cloudflare/sqlite-root.ts Files.commit 710fc945
     src/cloudflare/sqlite-root.ts Files.land b81011f6
     src/cloudflare/sqlite-root.ts Files.landing 7e1c9c5a
     src/cloudflare/sqlite-root.ts Files.landSpilled 729ec0ca
     src/cloudflare/sqlite-root.ts Files.preserve f3261b40
     src/cloudflare/sqlite-root.ts Files.discard 4f3f78db
     src/cloudflare/sqlite-root.ts Files.abandon b97a730f
     src/cloudflare/sqlite-root.ts Files.writing 99bb5a6e
     src/cloudflare/sqlite-root.ts Files.unclaim 7cc739fd
     src/cloudflare/sqlite-root.ts Files.flushInto 0a4be3fc
     src/cloudflare/sqlite-root.ts Files.flushed 4423f57a
     src/cloudflare/sqlite-root.ts SqliteHandle.getUniqueId e2185f10
     src/cloudflare/sqlite-root.ts SqliteFileHandle.createWritable 61853ee8
     src/cloudflare/sqlite-root.ts SqliteFileHandle.move f57ae7df
     src/cloudflare/sqlite-root.ts SqliteDirectoryHandle.discardEmptyClaim fe75ceca
     src/cloudflare/sqlite-root.ts SqliteDirectoryHandle.createExclusiveChild 6f137ed8
     src/cloudflare/sqlite-root.ts SqliteDirectoryHandle.getFileHandle a1593f6f
     src/cloudflare/sqlite-root.ts SqliteDirectoryHandle.removeEntry b44f5eee
     src/cloudflare/sqlite-meta.ts SqliteMeta.write de4ac945
     src/cloudflare/sqlite-meta.ts SqliteMeta.updateDurably 580e4c04
     src/cloudflare/sqlite-meta.ts SqliteMeta.moveIfVacant 9b7f4721
     src/cloudflare/sqlite-meta.ts SqliteMeta.flushInto f7d3668c
     src/cloudflare/sqlite-meta.ts SqliteMeta.flushed 86ecd069
     src/cloudflare/durable.ts settled bf0f7a10
     src/cloudflare/durable.ts flushOf b8a3cd3f
     src/cloudflare.ts createCloudflareKernel e59bb0c9
*)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Writers, MaxId, Writes, Truncates, Ops, Kinds, Faults, DirectFaults, Crashes,
          FixCurrent, FixUndo, FixRemoved, FixClaimWriters, FixPending, FixErrored,
          FixSchedule, FixReply

NC == 2
Chunks == 0..(NC - 1)
NoCut == NC
Names == {"a", "b"}
Ids == 2..MaxId
MaxV == 2 + Writes * Cardinality(Writers)
Vals == 0..MaxV
None == -1
Max(x, y) == IF x > y THEN x ELSE y
Min(x, y) == IF x < y THEN x ELSE y

Row(n, s) == [k |-> "row", name |-> n, size |-> s]
NoRow == [k |-> "none", name |-> "a", size |-> 0]
Gone == [k |-> "gone", name |-> "a", size |-> 0]
Clean == [k |-> "clean", name |-> "a", size |-> 0]
Rows == {Row(n, s) : n \in Names, s \in 0..NC}
Zeros == [i \in Chunks |-> 0]
Empty == [i \in Chunks |-> None]
Old == [i \in Chunks |-> i + 1]
Absent == [alive |-> FALSE, name |-> "a", size |-> 0, c |-> Zeros]
File(n, s, c) == [alive |-> TRUE, name |-> n, size |-> s, c |-> c]
NoClaim == "-"

VARIABLES
  dNode, dChunk, dStaged, dRetained, metaDur,
  ovNode, ovData, ovCut, retained, savedRetained, nextNode, metaOv, dirty, timer,
  wst, wnode, wsize, wvis, wstaged, wspilled, wparked, wended, gview, wlanded,
  claims, claimed, claimName,
  want, dwant, okUnlanded, usedDiscard, dropped,
  faults, crashes, ops, nextVal, writes, truncs

durable == <<dNode, dChunk, dStaged, dRetained, metaDur>>
overlay == <<ovNode, ovData, ovCut, retained, savedRetained, nextNode, metaOv, dirty, timer>>
writer == <<wst, wnode, wsize, wvis, wstaged, wspilled, wparked, wended, gview, wlanded>>
claim == <<claims, claimed, claimName>>
ghost == <<want, dwant, okUnlanded, usedDiscard, dropped>>
counts == <<faults, crashes, ops, nextVal, writes, truncs>>
vars == <<durable, overlay, writer, claim, ghost, counts>>

MemNode(id) ==
  IF ovNode[id].k = "clean" THEN dNode[id]
  ELSE IF ovNode[id].k = "gone" THEN NoRow
  ELSE ovNode[id]
Alive(id) == MemNode(id).k = "row"
Named(n) == {id \in Ids : Alive(id) /\ MemNode(id).name = n}
MemChild(n) == IF Named(n) = {} THEN 0 ELSE CHOOSE id \in Named(n) : TRUE
MemChunk(id, i) ==
  IF ovData[id][i] # None THEN ovData[id][i]
  ELSE IF i >= ovCut[id] THEN 0
  ELSE dChunk[id][i]
MemContent(id) == [i \in Chunks |-> IF i < MemNode(id).size THEN MemChunk(id, i) ELSE 0]
Writing(id, ws) == \E o \in Writers : ws[o] = "open" /\ wnode[o] = id

HasState(oD, oC, id) == oC[id] < NoCut \/ \E i \in Chunks : oD[id][i] # None
FNode(oN) ==
  [id \in Ids |-> IF oN[id].k = "clean" THEN dNode[id]
                  ELSE IF oN[id].k = "gone" THEN NoRow ELSE oN[id]]
FChunk(oN, oD, oC) ==
  [id \in Ids |-> [i \in Chunks |->
    IF ~HasState(oD, oC, id) THEN dChunk[id][i]
    ELSE IF oN[id].k # "gone" /\ oD[id][i] # None THEN oD[id][i]
    ELSE IF oN[id].k = "gone" \/ i >= oC[id] THEN 0
    ELSE dChunk[id][i]]]
FRetained == IF retained > savedRetained THEN Max(dRetained, retained) ELSE dRetained

CleanNodes == [id \in Ids |-> Clean]
CleanData == [id \in Ids |-> Empty]
CleanCut == [id \in Ids |-> NoCut]

Flush(oN, oD, oC, dc) ==
  /\ dNode' = FNode(oN)
  /\ dChunk' = dc
  /\ dRetained' = FRetained
  /\ metaDur' = metaDur \cup metaOv
  /\ ovNode' = CleanNodes
  /\ ovData' = CleanData
  /\ ovCut' = CleanCut
  /\ savedRetained' = retained
  /\ metaOv' = {}
  /\ dirty' = FALSE

CanFail == faults < Faults
Failed == faults' = faults + 1
LeaveTimer(fixed) == timer' = fixed

Init ==
  /\ dNode = [id \in Ids |-> IF id = 2 THEN Row("a", NC) ELSE NoRow]
  /\ dChunk = [id \in Ids |-> IF id = 2 THEN Old ELSE Zeros]
  /\ dStaged = [w \in Writers |-> Empty]
  /\ dRetained = 0
  /\ metaDur = {}
  /\ ovNode = CleanNodes
  /\ ovData = CleanData
  /\ ovCut = CleanCut
  /\ retained = 0
  /\ savedRetained = 0
  /\ nextNode = 3
  /\ metaOv = {}
  /\ dirty = FALSE
  /\ timer = FALSE
  /\ wst = [w \in Writers |-> "idle"]
  /\ wnode = [w \in Writers |-> 2]
  /\ wsize = [w \in Writers |-> 0]
  /\ wvis = [w \in Writers |-> 0]
  /\ wstaged = [w \in Writers |-> Empty]
  /\ wspilled = [w \in Writers |-> {}]
  /\ wparked = [w \in Writers |-> FALSE]
  /\ wended = [w \in Writers |-> "no"]
  /\ gview = [w \in Writers |-> Zeros]
  /\ wlanded = [w \in Writers |-> FALSE]
  /\ claims = [id \in Ids |-> NoClaim]
  /\ claimed = {}
  /\ claimName = [id \in Ids |-> "a"]
  /\ want = [id \in Ids |-> IF id = 2 THEN File("a", NC, Old) ELSE Absent]
  /\ dwant = want
  /\ okUnlanded = FALSE
  /\ usedDiscard = FALSE
  /\ dropped = FALSE
  /\ faults = 0
  /\ crashes = 0
  /\ ops = 0
  /\ nextVal = 3
  /\ writes = [w \in Writers |-> 0]
  /\ truncs = [w \in Writers |-> 0]

Gone1(w) ==
  /\ wst' = [wst EXCEPT ![w] = "gone"]
  /\ wnode' = [wnode EXCEPT ![w] = 2]
  /\ wsize' = [wsize EXCEPT ![w] = 0]
  /\ wvis' = [wvis EXCEPT ![w] = 0]
  /\ wspilled' = [wspilled EXCEPT ![w] = {}]
  /\ wparked' = [wparked EXCEPT ![w] = FALSE]
  /\ wended' = [wended EXCEPT ![w] = "no"]
  /\ gview' = [gview EXCEPT ![w] = Zeros]
  /\ wlanded' = [wlanded EXCEPT ![w] = FALSE]

Open(w, id, keep) ==
  /\ wst[w] = "idle"
  /\ Alive(id)
  /\ wst' = [wst EXCEPT ![w] = "open"]
  /\ wnode' = [wnode EXCEPT ![w] = id]
  /\ wsize' = [wsize EXCEPT ![w] = IF keep THEN MemNode(id).size ELSE 0]
  /\ wvis' = [wvis EXCEPT ![w] = IF keep THEN MemNode(id).size ELSE 0]
  /\ gview' = [gview EXCEPT ![w] = IF keep THEN MemContent(id) ELSE Zeros]
  /\ wended' = [wended EXCEPT ![w] = "no"]
  /\ wlanded' = [wlanded EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<durable, overlay, wstaged, wspilled, wparked, claim, ghost, counts>>

Write(w, i, spill) ==
  /\ wst[w] = "open" /\ wended[w] = "no"
  /\ writes[w] < Writes
  /\ LET v == nextVal
         st == [wstaged EXCEPT ![w][i] = v]
         sp == [wspilled EXCEPT ![w] = @ \ {i}]
         spilling == {o \in Writers : wst[o] = "open" /\ \E j \in Chunks : st[o][j] # None}
     IN /\ writes' = [writes EXCEPT ![w] = @ + 1]
        /\ nextVal' = nextVal + 1
        /\ wsize' = [wsize EXCEPT ![w] = Max(@, i + 1)]
        /\ gview' = [gview EXCEPT ![w][i] = v]
        /\ \/ /\ ~spill
              /\ wstaged' = st /\ wspilled' = sp
              /\ UNCHANGED <<dStaged, wparked, faults>>
           \/ /\ spill /\ CanFail /\ Failed
              /\ wstaged' = st /\ wspilled' = sp
              /\ UNCHANGED <<dStaged, wparked>>
           \/ /\ spill
              /\ dStaged' = [o \in Writers |-> IF o \in spilling
                               THEN [j \in Chunks |-> IF st[o][j] # None THEN st[o][j] ELSE dStaged[o][j]]
                               ELSE dStaged[o]]
              /\ wspilled' = [o \in Writers |-> IF o \in spilling
                               THEN sp[o] \cup {j \in Chunks : st[o][j] # None} ELSE sp[o]]
              /\ wstaged' = [o \in Writers |-> IF o \in spilling THEN Empty ELSE st[o]]
              /\ wparked' = [o \in Writers |-> IF o \in spilling THEN TRUE ELSE wparked[o]]
              /\ UNCHANGED faults
     /\ UNCHANGED <<dNode, dChunk, dRetained, metaDur, overlay, wst, wnode, wvis, wended,
                    wlanded, claim, ghost, crashes, ops, truncs>>

Truncate(w, s) ==
  /\ wst[w] = "open" /\ wended[w] = "no"
  /\ truncs[w] < Truncates
  /\ s # wsize[w]
  /\ truncs' = [truncs EXCEPT ![w] = @ + 1]
  /\ IF s < wsize[w]
       THEN /\ wstaged' = [wstaged EXCEPT ![w] = [i \in Chunks |-> IF i >= s THEN None ELSE @[i]]]
            /\ wspilled' = [wspilled EXCEPT ![w] = {i \in @ : i < s}]
       ELSE UNCHANGED <<wstaged, wspilled>>
  /\ wsize' = [wsize EXCEPT ![w] = s]
  /\ wvis' = [wvis EXCEPT ![w] = Min(@, s)]
  /\ gview' = [gview EXCEPT ![w] = [i \in Chunks |-> IF i < s THEN @[i] ELSE 0]]
  /\ UNCHANGED <<durable, overlay, wst, wnode, wparked, wended, wlanded, claim, ghost,
                 faults, crashes, ops, nextVal, writes>>

Refuse(w) == claims' = IF FixClaimWriters THEN [claims EXCEPT ![wnode[w]] = NoClaim] ELSE claims

Finish(w, landed, pk, st, sp) ==
  \/ /\ ~pk
     /\ Gone1(w)
     /\ wstaged' = [st EXCEPT ![w] = Empty]
     /\ Refuse(w)
     /\ okUnlanded' = (okUnlanded \/ ~landed)
     /\ UNCHANGED <<dStaged, faults>>
  \/ /\ pk
     /\ dStaged' = [dStaged EXCEPT ![w] = Empty]
     /\ Gone1(w)
     /\ wstaged' = [st EXCEPT ![w] = Empty]
     /\ Refuse(w)
     /\ okUnlanded' = (okUnlanded \/ ~landed)
     /\ UNCHANGED faults
  \/ /\ pk /\ CanFail /\ Failed
     /\ wstaged' = [st EXCEPT ![w] = Empty]
     /\ wspilled' = sp
     /\ wended' = [wended EXCEPT ![w] = "close"]
     /\ wlanded' = [wlanded EXCEPT ![w] = landed]
     /\ UNCHANGED <<dStaged, wst, wnode, wsize, wvis, wparked, gview, claims, okUnlanded>>

Retry(w) ==
  /\ wst[w] = "open" /\ wended[w] = "close"
  /\ timer' = (timer \/ dirty)
  /\ Finish(w, wlanded[w], wparked[w], wstaged, wspilled)
  /\ UNCHANGED <<dNode, dChunk, dRetained, metaDur, ovNode, ovData, ovCut, retained,
                 savedRetained, nextNode, metaOv, dirty, claimed, claimName,
                 want, dwant, usedDiscard, dropped, crashes, ops, nextVal, writes, truncs>>

RemovedClose(w) ==
  /\ wst[w] = "open" /\ wended[w] = "no"
  /\ ~Alive(wnode[w])
  /\ IF FixRemoved
       THEN /\ \/ /\ ~wparked[w]
                  /\ Gone1(w) /\ wstaged' = [wstaged EXCEPT ![w] = Empty]
                  /\ Refuse(w)
                  /\ UNCHANGED <<dStaged, faults>>
               \/ /\ wparked[w]
                  /\ dStaged' = [dStaged EXCEPT ![w] = Empty]
                  /\ Gone1(w) /\ wstaged' = [wstaged EXCEPT ![w] = Empty]
                  /\ Refuse(w)
                  /\ UNCHANGED faults
               \/ /\ wparked[w] /\ CanFail /\ Failed
                  /\ wstaged' = [wstaged EXCEPT ![w] = Empty]
                  /\ wended' = [wended EXCEPT ![w] = "error"]
                  /\ UNCHANGED <<dStaged, wst, wnode, wsize, wvis, wspilled, wparked, gview,
                                 wlanded, claims>>
            /\ UNCHANGED <<okUnlanded, timer>>
       ELSE /\ Finish(w, FALSE, wparked[w], wstaged, wspilled)
            /\ timer' = (timer \/ dirty)
  /\ UNCHANGED <<dNode, dChunk, dRetained, metaDur, ovNode, ovData, ovCut, retained,
                 savedRetained, nextNode, metaOv, dirty, claimed, claimName,
                 want, dwant, usedDiscard, dropped, crashes, ops, nextVal, writes, truncs>>

Land(w) ==
  /\ wst[w] = "open" /\ wended[w] = "no"
  /\ Alive(wnode[w])
  /\ LET id == wnode[w]
         r == MemNode(id)
         cut == IF wvis[w] < r.size THEN wvis[w] ELSE NoCut
         touched == {i \in Chunks : wstaged[w][i] # None} \cup wspilled[w]
         others == {o \in Writers : o # w /\ wst[o] = "open" /\ wended[o] = "no"
                                    /\ wnode[o] = id /\ wvis[o] > 0}
         copy(o) == {i \in touched : i < wvis[o]} \cup {i \in Chunks : cut <= i /\ i < wvis[o]}
         pst == [o \in Writers |-> IF o \in others
                  THEN [i \in Chunks |-> IF i \in copy(o) /\ wstaged[o][i] = None
                                            /\ i \notin wspilled[o]
                                         THEN MemChunk(id, i) ELSE wstaged[o][i]]
                  ELSE wstaged[o]]
         d1 == [i \in Chunks |-> IF cut < NoCut /\ i >= cut THEN None ELSE ovData[id][i]]
         c1 == Min(cut, ovCut[id])
         d2 == [i \in Chunks |-> IF wstaged[w][i] # None THEN wstaged[w][i] ELSE d1[i]]
         d3 == [i \in Chunks |-> IF i \in wspilled[w] THEN None ELSE d2[i]]
         oN == [ovNode EXCEPT ![id] = Row(r.name, wsize[w])]
         oD2 == [ovData EXCEPT ![id] = d2]
         oD3 == [ovData EXCEPT ![id] = d3]
         oC == [ovCut EXCEPT ![id] = c1]
         spilled == wspilled[w] # {}
         rows == IF FixCurrent THEN wspilled[w] ELSE {i \in Chunks : dStaged[w][i] # None}
         fc == FChunk(oN, oD3, oC)
         dc == [fc EXCEPT ![id] = [i \in Chunks |->
                  IF i \in rows /\ dStaged[w][i] # None THEN dStaged[w][i] ELSE fc[id][i]]]
         landed == [want EXCEPT ![id] = File(r.name, wsize[w], gview[w])]
     IN \/ /\ ~spilled
           /\ ovNode' = oN /\ ovData' = oD2 /\ ovCut' = oC
           /\ dirty' = TRUE /\ timer' = TRUE
           /\ want' = landed
           /\ Finish(w, TRUE, wparked[w], pst, wspilled)
           /\ UNCHANGED <<dNode, dChunk, dRetained, metaDur, retained, savedRetained,
                          metaOv, dwant>>
        \/ /\ spilled
           /\ Flush(oN, oD3, oC, dc)
           /\ dStaged' = [dStaged EXCEPT ![w] = Empty]
           /\ timer' = FALSE
           /\ want' = landed
           /\ dwant' = landed
           /\ Gone1(w)
           /\ wstaged' = [pst EXCEPT ![w] = Empty]
           /\ Refuse(w)
           /\ UNCHANGED <<retained, okUnlanded, faults>>
        \/ /\ spilled /\ DirectFaults /\ CanFail /\ Failed
           /\ dirty' = TRUE
           /\ LeaveTimer(FixSchedule)
           /\ wended' = [wended EXCEPT ![w] = IF FixErrored THEN "error" ELSE "no"]
           /\ IF FixUndo
                THEN /\ wstaged' = pst
                     /\ UNCHANGED <<ovNode, ovData, ovCut>>
                ELSE /\ wstaged' = [pst EXCEPT ![w] = Empty]
                     /\ ovNode' = oN /\ ovData' = oD3 /\ ovCut' = oC
           /\ UNCHANGED <<durable, retained, savedRetained, metaOv, want, dwant, wst, wnode,
                          wsize, wvis, wspilled, wparked, gview, wlanded, claims, okUnlanded>>
  /\ UNCHANGED <<nextNode, claimed, claimName, usedDiscard, dropped, crashes, ops, nextVal,
                 writes, truncs>>

Close(w) == Retry(w) \/ RemovedClose(w) \/ Land(w)

RemoveTree(id) ==
  /\ ovNode' = [ovNode EXCEPT ![id] = Gone]
  /\ ovData' = [ovData EXCEPT ![id] = Empty]
  /\ ovCut' = [ovCut EXCEPT ![id] = 0]

Unclaim(n, id, ws, cl) ==
  IF MemChild(n) # id \/ MemNode(id).size # 0
    THEN /\ claims' = cl
         /\ UNCHANGED <<ovNode, ovData, ovCut, dirty, timer, want, usedDiscard>>
    ELSE IF FixClaimWriters /\ Writing(id, ws)
    THEN /\ claims' = [cl EXCEPT ![id] = n]
         /\ UNCHANGED <<ovNode, ovData, ovCut, dirty, timer, want, usedDiscard>>
    ELSE /\ claims' = [cl EXCEPT ![id] = NoClaim]
         /\ RemoveTree(id)
         /\ dirty' = TRUE /\ timer' = TRUE
         /\ want' = [want EXCEPT ![id] = Absent]
         /\ usedDiscard' = (usedDiscard \/ \E o \in Writers : ws[o] = "open" /\ wnode[o] = id
                                                              /\ wended[o] = "no")

AfterAbort(w, ws) ==
  LET id == wnode[w] IN
  IF ~FixClaimWriters \/ claims[id] = NoClaim \/ Writing(id, ws)
    THEN /\ UNCHANGED <<claims, ovNode, ovData, ovCut, dirty, timer, want, usedDiscard>>
    ELSE Unclaim(claims[id], id, ws, [claims EXCEPT ![id] = NoClaim])

Abort(w) ==
  /\ wst[w] = "open"
  /\ LET ended == IF wended[w] = "no" THEN "abort" ELSE wended[w]
         gone == [wst EXCEPT ![w] = "gone"]
     IN \/ /\ ~wparked[w]
           /\ Gone1(w) /\ wstaged' = [wstaged EXCEPT ![w] = Empty]
           /\ AfterAbort(w, gone)
           /\ UNCHANGED <<dStaged, faults>>
        \/ /\ wparked[w]
           /\ dStaged' = [dStaged EXCEPT ![w] = Empty]
           /\ Gone1(w) /\ wstaged' = [wstaged EXCEPT ![w] = Empty]
           /\ AfterAbort(w, gone)
           /\ UNCHANGED faults
        \/ /\ wparked[w] /\ CanFail /\ Failed
           /\ wstaged' = [wstaged EXCEPT ![w] = Empty]
           /\ UNCHANGED dStaged
           /\ IF FixPending
                THEN /\ wended' = [wended EXCEPT ![w] = ended]
                     /\ UNCHANGED <<wst, wnode, wsize, wvis, wspilled, wparked, gview, wlanded>>
                ELSE Gone1(w)
           /\ UNCHANGED <<claims, ovNode, ovData, ovCut, dirty, timer, want, usedDiscard>>
  /\ UNCHANGED <<dNode, dChunk, dRetained, metaDur, retained, savedRetained, nextNode, metaOv,
                 claimed, claimName, dwant, okUnlanded, dropped, crashes, ops, nextVal, writes,
                 truncs>>

TreeOp(kind) == kind \in Kinds /\ ops < Ops /\ ops' = ops + 1
TreeSame == UNCHANGED <<durable, retained, savedRetained, metaOv, writer, claimed, claimName,
                        dwant, okUnlanded, dropped, faults, crashes, nextVal, writes, truncs>>

Remove(n) ==
  /\ TreeOp("remove")
  /\ MemChild(n) # 0
  /\ LET id == MemChild(n) IN
       /\ RemoveTree(id)
       /\ want' = [want EXCEPT ![id] = Absent]
  /\ dirty' = TRUE /\ timer' = TRUE
  /\ UNCHANGED <<nextNode, claims, usedDiscard>>
  /\ TreeSame

Move(id, to) ==
  /\ TreeOp("move")
  /\ Alive(id) /\ MemNode(id).name # to
  /\ LET taken == MemChild(to)
         placed == [ovNode EXCEPT ![id] = Row(to, MemNode(id).size)]
     IN IF taken = 0
          THEN /\ ovNode' = placed
               /\ want' = [want EXCEPT ![id].name = to]
               /\ UNCHANGED <<ovData, ovCut>>
          ELSE /\ ovNode' = [placed EXCEPT ![taken] = Gone]
               /\ ovData' = [ovData EXCEPT ![taken] = Empty]
               /\ ovCut' = [ovCut EXCEPT ![taken] = 0]
               /\ want' = [want EXCEPT ![id].name = to, ![taken] = Absent]
  /\ dirty' = TRUE /\ timer' = TRUE
  /\ UNCHANGED <<nextNode, claims, usedDiscard>>
  /\ TreeSame

Create(n, exclusive) ==
  /\ TreeOp(IF exclusive THEN "claim" ELSE "create")
  /\ MemChild(n) = 0
  /\ nextNode <= MaxId
  /\ LET id == nextNode IN
       /\ ovNode' = [ovNode EXCEPT ![id] = Row(n, 0)]
       /\ want' = [want EXCEPT ![id] = File(n, 0, Zeros)]
       /\ nextNode' = nextNode + 1
       /\ IF exclusive
            THEN /\ claimed' = claimed \cup {id}
                 /\ claimName' = [claimName EXCEPT ![id] = n]
            ELSE UNCHANGED <<claimed, claimName>>
  /\ dirty' = TRUE /\ timer' = TRUE
  /\ UNCHANGED <<ovData, ovCut, claims, usedDiscard>>
  /\ UNCHANGED <<durable, retained, savedRetained, metaOv, writer, dwant, okUnlanded, dropped,
                 faults, crashes, nextVal, writes, truncs>>

Discard(id) ==
  /\ TreeOp("claim")
  /\ id \in claimed
  /\ Unclaim(claimName[id], id, wst, claims)
  /\ UNCHANGED nextNode
  /\ TreeSame

Export(id) ==
  /\ TreeOp("export")
  /\ Alive(id)
  /\ retained' = IF id > retained THEN Max(id, nextNode - 1) ELSE retained
  /\ metaOv' = metaOv \cup {id}
  /\ dirty' = TRUE /\ timer' = TRUE
  /\ UNCHANGED <<durable, ovNode, ovData, ovCut, savedRetained, nextNode, writer, claim, ghost,
                 faults, crashes, nextVal, writes, truncs>>

Tick ==
  /\ timer
  /\ IF ~dirty
       THEN /\ timer' = FALSE
            /\ UNCHANGED <<durable, ovNode, ovData, ovCut, savedRetained, metaOv,
                           dirty, dwant, faults>>
       ELSE \/ /\ Flush(ovNode, ovData, ovCut, FChunk(ovNode, ovData, ovCut))
               /\ timer' = FALSE
               /\ dwant' = want
               /\ UNCHANGED <<dStaged, faults>>
            \/ /\ CanFail /\ Failed
               /\ timer' = TRUE
               /\ UNCHANGED <<durable, ovNode, ovData, ovCut, savedRetained, metaOv,
                              dirty, dwant>>
  /\ UNCHANGED <<retained, nextNode, writer, claim, want, okUnlanded, usedDiscard, dropped,
                 crashes, ops, nextVal, writes, truncs>>

Point(kind) ==
  /\ dirty
  /\ \/ /\ Flush(ovNode, ovData, ovCut, FChunk(ovNode, ovData, ovCut))
        /\ timer' = FALSE
        /\ dwant' = want
        /\ UNCHANGED <<dStaged, faults, dropped>>
     \/ /\ DirectFaults /\ CanFail /\ Failed
        /\ LeaveTimer(FixSchedule)
        /\ dropped' = (dropped \/ (kind = "reply" /\ ~FixReply))
        /\ UNCHANGED <<durable, ovNode, ovData, ovCut, savedRetained, metaOv, dirty, dwant>>
  /\ UNCHANGED <<retained, nextNode, writer, claim, want, okUnlanded, usedDiscard, crashes, ops,
                 nextVal, writes, truncs>>

Restart ==
  /\ crashes < Crashes
  /\ crashes' = crashes + 1
  /\ dStaged' = [w \in Writers |-> Empty]
  /\ ovNode' = CleanNodes /\ ovData' = CleanData /\ ovCut' = CleanCut
  /\ retained' = dRetained /\ savedRetained' = dRetained
  /\ nextNode' = Max(Max(1, dRetained),
                     IF \E id \in Ids : dNode[id].k = "row"
                       THEN CHOOSE id \in Ids : dNode[id].k = "row"
                                /\ \A x \in Ids : dNode[x].k = "row" => x <= id
                       ELSE 1) + 1
  /\ metaOv' = {}
  /\ dirty' = FALSE /\ timer' = FALSE
  /\ wst' = [w \in Writers |-> IF wst[w] = "open" THEN "gone" ELSE wst[w]]
  /\ wnode' = [w \in Writers |-> 2]
  /\ wsize' = [w \in Writers |-> 0]
  /\ wvis' = [w \in Writers |-> 0]
  /\ wstaged' = [w \in Writers |-> Empty]
  /\ wspilled' = [w \in Writers |-> {}]
  /\ wparked' = [w \in Writers |-> FALSE]
  /\ wended' = [w \in Writers |-> "no"]
  /\ gview' = [w \in Writers |-> Zeros]
  /\ wlanded' = [w \in Writers |-> FALSE]
  /\ claims' = [id \in Ids |-> NoClaim]
  /\ claimed' = {}
  /\ want' = dwant
  /\ UNCHANGED <<dNode, dChunk, dRetained, metaDur, claimName, dwant, okUnlanded, usedDiscard,
                 dropped, faults, ops, nextVal, writes, truncs>>

Next ==
  \/ \E w \in Writers, id \in Ids, keep \in BOOLEAN : Open(w, id, keep)
  \/ \E w \in Writers, i \in Chunks, spill \in BOOLEAN : Write(w, i, spill)
  \/ \E w \in Writers, s \in 0..NC : Truncate(w, s)
  \/ \E w \in Writers : Close(w) \/ Abort(w)
  \/ \E n \in Names : Remove(n) \/ Create(n, FALSE) \/ Create(n, TRUE)
  \/ \E id \in Ids, to \in Names : Move(id, to)
  \/ \E id \in Ids : Discard(id) \/ Export(id)
  \/ Tick
  \/ \E kind \in {"call", "reply"} : Point(kind)
  \/ Restart

Spec == Init /\ [][Next]_vars

Perms == Permutations(Writers)

TypeOK ==
  /\ dNode \in [Ids -> Rows \cup {NoRow}]
  /\ dChunk \in [Ids -> [Chunks -> Vals]]
  /\ dStaged \in [Writers -> [Chunks -> Vals \cup {None}]]
  /\ ovNode \in [Ids -> Rows \cup {Gone, Clean}]
  /\ ovData \in [Ids -> [Chunks -> Vals \cup {None}]]
  /\ ovCut \in [Ids -> 0..NoCut]
  /\ wst \in [Writers -> {"idle", "open", "gone"}]
  /\ wstaged \in [Writers -> [Chunks -> Vals \cup {None}]]
  /\ wspilled \in [Writers -> SUBSET Chunks]
  /\ wended \in [Writers -> {"no", "close", "abort", "error"}]
  /\ \A w \in Writers : wst[w] = "open" => wvis[w] <= wsize[w] /\ wsize[w] <= NC
  /\ \A w \in Writers : \A i \in Chunks : ~(wstaged[w][i] # None /\ i \in wspilled[w])
  /\ \A w \in Writers : \A i \in wspilled[w] : dStaged[w][i] # None
  /\ claims \in [Ids -> Names \cup {NoClaim}]
  /\ nextNode \in 2..(MaxId + 1)

MemWhole ==
  \A id \in Ids :
    /\ Alive(id) = want[id].alive
    /\ Alive(id) =>
         /\ MemNode(id).name = want[id].name
         /\ MemNode(id).size = want[id].size
         /\ MemContent(id) = want[id].c

Tidy ==
  \A id \in Ids : Alive(id) => \A i \in Chunks : i >= MemNode(id).size => MemChunk(id, i) = 0

DurWhole ==
  \A id \in Ids :
    /\ (dNode[id].k = "row") = dwant[id].alive
    /\ dNode[id].k = "row" =>
         /\ dNode[id].name = dwant[id].name
         /\ dNode[id].size = dwant[id].size
         /\ \A i \in Chunks : i < dNode[id].size => dChunk[id][i] = dwant[id].c[i]

DurTidy ==
  \A id \in Ids : \A i \in Chunks :
    (dNode[id].k # "row" \/ i >= dNode[id].size) => dChunk[id][i] = 0

Unique ==
  \A x, y \in Ids : x # y =>
    /\ ~(Alive(x) /\ Alive(y) /\ MemNode(x).name = MemNode(y).name)
    /\ ~(dNode[x].k = "row" /\ dNode[y].k = "row" /\ dNode[x].name = dNode[y].name)

Counted ==
  ((\E id \in Ids : ovNode[id].k # "clean" \/ HasState(ovData, ovCut, id))
     \/ metaOv # {} \/ retained > savedRetained) => dirty

Scheduled == dirty => timer

CloseLanded == ~okUnlanded

ClaimInUse == ~usedDiscard

Pending == \A id \in Ids : claims[id] # NoClaim => Writing(id, wst)

Retained == \A id \in metaOv \cup metaDur : id < nextNode

Answered == ~dropped
====
