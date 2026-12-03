---- MODULE RenameJournal ----
(* The journal of a copy-fallback rename on a private root, and its recovery at the next boot:
   OpfsFs.privateCopy -> privateFileCopy in src/fs/opfs.ts and what they call, with the cleanup of
   the old source in src/fs/rename-cleanup.ts and the admission of src/fs/private-rename.ts.

   One file, at "old", is renamed to "new" (where a file may already be) by one kernel, on a root
   with no peer transport (no channel: Node, a local folder, a Durable Object). The file's handle has
   no native move(), so the rename copies it (usePrivateCopy throws PRIVATE_COPY, privateOp takes
   PrivateRename.exclusive). A kernel is one boot: its tab or process may stop at any step, and the
   next boot runs reconcile(), which replays what the journal holds before the kernel serves any
   call. Steps, each an await of the code; every write to the meta store may fail, and a failed
   write may have landed:
     RStart        PrivateRename.exclusive: waits for the calls in flight on the two names (drain)
                   and admits no new ones until the rename returns
     RIntend       intend(): the intent record {from, to, root, privateCopy} in the meta store
     RRead/RWrite  copyBytes(): getFile() of the source, then getFileHandle(create), writeCopy() at
                   "new", which replaces its bytes in one step. A failure is undone by the catch: a
                   "new" it created is removed (RUndo), then retireIntent() (RRetire)
     RFailed       failedPrivateFile() (FixPending), still inside the exclusive admission: a durable
                   read that finds no record is a plain error and frees both names; a record, or a
                   read that fails, goes through deferReplay() and holdReplay(), which reserve both
                   names (FixCommittedTarget: "new" not once copyCommitted() proves the move), and
                   the call is EINPROGRESS. Only a failure before the move gets here
     RCommit       commitPrivateCopy(): meta.get of both rows, then meta.move, which leaves at "old"
                   a vacated mark with a new inode and the copy's manifest (copyCommit: the stamp of
                   the source as copyBytes read it). A move that throws may have landed: the rename
                   (onFileCommit) rereads the rows, and goes on as committed if the mark proves it
     RRelease      releaseSource(): the wait goes, "old" is reserved (syncSourceReservation), then
                   the intent becomes cleanup-only (sourceCleanup = the mark's inode). The rename
                   (onFileCommit) ignores a failure here: it has committed, and returns
     Cl*           cleanSource(), slot c: the per-intent lock (ClLock: localCleanup, and a Web Lock
                   where there is one), the record and the mark (ClCheck), removeReserved() ->
                   removeOne() opens the source and compares it with the manifest (ClProbe),
                   removeChecked() rereads the mark and the record (ClOwns), reopens and compares
                   again (ClRecheck) and removes (ClRemove); then the mark gets a new inode (ClMark),
                   the intent is retired and the reservation dropped (ClRetire). A failed or refused
                   removal keeps the record and the reservation
     RCleaned      the rename returns once its cleanSource() has. Once the move is done
                   (onFileCommit), what follows it may throw (the cleanup, restamp, the notices):
                   privateFileCopy logs it and returns, so a committed rename succeeds
     UStart/UEnd   writeFile or rm by name from a program: gate.enter, reservedOp(), the call, which
                   checks the reservations again (refuse()). For a reserved name reservedOp retries
                   (retrySource: cleanSource() for a cleanup record, one attempt in flight; for a copy
                   record, observeRollPhase() drops the wait, and with it "new"'s reservation, once
                   the copyCommit proves the move, and a record with a wait is nudged; anything else
                   loses its reservation), and the call is EBUSY while the name stays reserved. For
                   another name refreshReservation() does the same without the attempts
     WOpen/WClose  a write session on the file, opened at "old" before the rename, and its close
     Crash         the kernel stops: its memory and calls go, OPFS and the meta store stay
     Boot/RReplay  reconcile() -> finishRenames() -> replayWithLock() -> finishRename() ->
                   replayRecord(): a record with a retry is held (holdReplay) and replayed now or,
                   still waiting, later; a cleanup record runs cleanSource(); a copy record runs
                   resumeCopiedTree(): a mark with this intent's copyCommit only releases the source;
                   else (FixPending) admitReplay() takes PrivateRename.exclusive on both names and
                   precommitCopy() -> placeReplay() -> replayCopy() keeps a file at "new" with the
                   source's bytes, publishes into a vacant name, and is EBUSY otherwise, then
                   commits; a gone source retires the record. A replay that fails is deferred
                   (deferReplay, holdReplay) and later nudged by a call on a reserved name

   Promises:
     Agree          once nothing is in flight and the journal and reservations are empty, each name
                    holds what the calls that returned say: a write that returned is there, and a
                    rename that returned moved the file; one that failed, was EINPROGRESS or was cut
                    short by a stop may have moved it or not, but not after a later call returned
     NoLiveRemoval  cleanup removes only the copy's source, with the bytes the manifest recorded
     NoLegacy       the replay of these records never takes the legacy path (oldCopy)
     PendingBlocks  (a) while a copy record is live and its move is not durable, a running kernel
                    refuses writes to both names, from when the exclusive admission ends and through
                    failed replays. A differing "new" may stay reserved: nothing is rolled back or
                    overwritten, and there is no promise that the names come free
     OldProtected   (b) once the move is durable, "old" stays reserved until its cleanup is done
     NoRecopy       (b) and the replay never copies over the destination again
     Writable       (b) once the move is durable, a call on "new" is not EBUSY, and (c) once the
                    record is retired, a call on either name is not

   The fixes, each a constant. RenameJournal.cfg has them all; each RenameJournalBroken<Fix>.cfg is
   the code without that fix and must break:
     FixDrain        the copy drains the calls in flight on its names and admits none until it
                     returns (#2125, fb0d79c6)
     FixCleanupPhase after the commit the intent becomes cleanup-only and the old name reserved
                     before anything is removed, by the copyCommit the move leaves (#2153, 40bc155e).
                     Without it commitPrivateCopy removed the source by name (RPremove) and retired
                     the intent, nothing proves a move that threw, and the replay copied a source
                     that was still there over the destination again
     FixStamp        cleanup removes the source only while it is the entry the copy recorded, by
                     size, mtime and version (#2153, c61c4fa6); without it, whatever is at the name
     FixSerialize    cleanups of one intent run one at a time: localCleanup in a realm, the Web Lock
                     across tabs (#2253, ce7e157b); without it a nudged replay's cleanup and a
                     conflicting call's retry of it overlap
     FixPending      #2428 (on #2322's replay): a private file rename whose outcome is not known
                     (failedPrivateFile) is EINPROGRESS with both names reserved before its
                     exclusive admission ends, a deferred replay of an uncommitted copy reserves both
                     (holdReplay's privateTarget), a proved commit frees "new" (onFileCommit in
                     commitPrivateCopy, observeRollPhase), and the replay compares instead of copying
                     over the destination (#2322's admitReplay and replayCopy). Without it (main), a
                     failed call leaves its copy record live with nothing reserving the names: a
                     write returns, and the next replay copies the source over the destination or
                     moves a file written later (#2424)
     FixCommittedTarget  #2428 (1d0e08cf): holdReplay reserves "new" only while copyCommitted() does
                     not prove the move. Without it (45bf1f81) a replay of a committed copy whose
                     cleanup-only write fails reserves "new" again, and a write to "new" that races
                     the nudged replay, or the first one after a boot, is EBUSY after the rename
                     returned
   With FixPending, the reservations alone keep "old" unwritten until its cleanup ends, so
   RenameJournalBrokenStamp.cfg takes the stamp out of main (FixPending FALSE), where a move that
   throws but lands leaves "old" writable; the stamp is still what guards against writers outside
   this protocol. RenameJournalBrokenPending.cfg is main, and breaks Agree as #2424 does; it breaks
   PendingBlocks in two steps.
   An assumption, a constant:
     PathBound       identity is by path, as Chrome's getUniqueId(), isSameEntry() and remove() are:
                     an entry recreated at the name passes the id checks, and remove() removes what is
                     at the name when it runs. TRUE everywhere, the weaker case: the memory and SQLite
                     roots compare object identity and remove conditionally

   Not modelled: directories, the coordinated copy of a root with peers and its handshake, the
   staged swap over an empty directory, legacy records (oldCopy, recoverLegacyTree, and cleanup
   records whose only evidence is physicalSource, #2340), the 250 ms and 500 ms waits (EBUSY, no
   effect), the replay's backoff (a nudge may come at any time), I/O errors in the rereads that
   decide a reservation (observeRollPhase, copyCommitted), which fail closed, and edits of the same size within one clock tick (the stamp tells every write apart
   here). Every kernel on the root runs this protocol: a pass says nothing about an older kernel,
   or any other writer, on the same root. A private root has one kernel at a time; the calls of a
   boot that stopped do not run on.

   Bounds: one rename, MaxOps calls by name, one write session, MaxCrashes stops, a file at "new"
   or none. RenameJournal.cfg: MaxOps = 4, MaxCrashes = 3 (5.7 M states, 23 s and 540 MB on one
   core). Each Broken configuration has the fewest that break it. MaxOps = 5 with MaxCrashes = 4
   holds too (22 M states, 2.8 GB, half a minute on 4 cores): run that by hand after changing the
   model. No symmetry: the names and the cleanup slots play different parts.

   The two-name model has one intent. ForeignAtCommit injects a stale vacated source and matching
   destination inode into the preliminary row comparison only; it is not this operation's mark.
   FixLiveCommit (7c278bd1) forbids treating those rows as an acknowledgement of a fresh call.
   A replay can still recognize an already-applied move. OwnLiveCommit checks that a live call
   enters its release phase only after its own move. The real lost-reply check also compares the
   intended generation, intent UUID, destination path and inode; concrete mismatches are covered
   by the private-file fault tests, rather than treated as arbitrary metadata corruption here.

   Code (compared with the source-only 7c278bd1 and the exact main import ef0c7a78, #2428;
   `npm run models -- --stamp RenameJournal` after comparing again):
     src/fs/opfs.ts OpfsFs.privateOp 0eb6dca0
     src/fs/opfs.ts OpfsFs.usePrivateCopy 8736f574
     src/fs/opfs.ts OpfsFs.moveTo 01ae749d
     src/fs/opfs.ts OpfsFs.privateCopy d318d086
     src/fs/opfs.ts OpfsFs.privateFileCopy ae3fe333
     src/fs/opfs.ts OpfsFs.failedPrivateFile e93fad74
     src/fs/opfs.ts OpfsFs.commitPrivateCopy dc610d89
     src/fs/opfs.ts OpfsFs.retireIntent bea3993f
     src/fs/opfs.ts OpfsFs.releaseSource 252d59fa
     src/fs/opfs.ts OpfsFs.removeReserved b4ba061e
     src/fs/opfs.ts OpfsFs.cleanSource 75821368
     src/fs/opfs.ts OpfsFs.copyBytes 835a2f79
     src/fs/opfs.ts OpfsFs.writeCopy 1fb2ef4d
     src/fs/opfs.ts OpfsFs.copyCommitted 3645fd27
     src/fs/opfs.ts OpfsFs.observeRollPhase 89d34148
     src/fs/opfs.ts OpfsFs.holdReplay d3d0d4bd
     src/fs/opfs.ts OpfsFs.deferReplay d7f268a5
     src/fs/opfs.ts OpfsFs.nudgeReplay 721d1f0e
     src/fs/opfs.ts OpfsFs.retrySource b2e1c3ae
     src/fs/opfs.ts OpfsFs.syncSourceReservation d7b54146
     src/fs/opfs.ts OpfsFs.reservedOp 842feb23
     src/fs/opfs.ts OpfsFs.refreshReservation 8a4d56aa
     src/fs/opfs.ts OpfsFs.reservationAt da3b9a8a
     src/fs/opfs.ts OpfsFs.intend 961fe0b5
     src/fs/opfs.ts OpfsFs.finishRenames 8d60625b
     src/fs/opfs.ts OpfsFs.replayWithLock 38224df7
     src/fs/opfs.ts OpfsFs.finishRename 93e9bd9a
     src/fs/opfs.ts OpfsFs.replayRecord 26840a16
     src/fs/opfs.ts OpfsFs.resumeCopiedTree fef08cd0
     src/fs/opfs.ts OpfsFs.admitReplay 428df71f
     src/fs/opfs.ts OpfsFs.precommitCopy d42ab88d
     src/fs/opfs.ts OpfsFs.placeReplay 57c92d9d
     src/fs/opfs.ts OpfsFs.replayCopy 333f969e
     src/fs/opfs.ts OpfsFs.verifyReplayCopy 4e55e3b9
     src/fs/opfs.ts OpfsFs.reconcile 4d6452f4
     src/fs/rename-cleanup.ts localCleanup 0009d9c7
     src/fs/rename-cleanup.ts removeChecked ef04b02f
     src/fs/rename-cleanup.ts removeOne c342bcb5
     src/fs/rename-cleanup.ts removeCopied 14fcbce2
     src/fs/rename-cleanup.ts copiedEntry 30cadfa3
     src/fs/rename-manifest.ts RenameManifest.marker 3cd5bc3a
     src/fs/private-rename.ts PrivateRename.enter dd77fa08
     src/fs/private-rename.ts PrivateRename.drain 098cd253
     src/fs/private-rename.ts PrivateRename.exclusive f68db424
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS MaxOps, MaxCrashes, FixDrain, FixCleanupPhase, FixStamp, FixSerialize, FixPending,
          FixCommittedTarget, PathBound, FixLiveCommit, ForeignAtCommit

Names == {"old", "new"}
Slots == {1, 2}
A == 1
B == 2
Root == 1
None == [o |-> 0, d |-> 0]
NoRec == [ph |-> "none", id |-> 0, retry |-> FALSE]
Free == [pc |-> "free", id |-> 0, st |-> None, chk |-> 0, by |-> "none"]

VARIABLES
  alive,      \* the kernel runs
  booting,    \* its reconcile() has not returned: no call is served
  crashes,
  phys,       \* phys[n]: the entry at name n, [o: object, d: its bytes], None when there is none
  mark,       \* the row at "old": [vac: vacated, ino, st: the copyCommit manifest's stamp]
  newRow,     \* the row at "new" carries the source's inode (the commit moved it there)
  rec,        \* the intent record: none, copy, or clean (sourceCleanup = id); retry when deferred
  rsv,        \* the kernel's reservation of "old" (pendingSources)
  stalled,    \* the kernel holds a local replay wait for the record (stalled)
  rsvNew,     \* that wait reserves "new" too (stalled's privateTarget, FixPending)
  gate,       \* PrivateRename.exclusive's barrier on the two names
  r,          \* the rename, or the replay of its record
  cl,         \* cleanSource() calls in flight
  lockH,      \* the slot holding the per-intent cleanup lock, 0 for none
  u,          \* a write or removal by name
  wr,         \* the write session on the file
  ops,        \* calls by name started
  renamed,    \* the rename was called
  nextO,      \* next object, inode and bytes value
  specs,      \* what the returned calls allow: [m: name -> bytes (0: none), f: the file's name, ren]
  removedLive,  \* cleanup removed an entry that was not the copy's source
  refused     \* a call by name was EBUSY where FixPending promises it is not

vars == <<alive, booting, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, gate, r, cl,
          lockH, u, wr, ops, renamed, nextO, specs, removedLive, refused>>

Fresh(n) == [o |-> nextO, d |-> n]

\* the rename applied to a world it may have run in
Moved(s) == [m |-> [old |-> 0, new |-> s.m["old"]],
             f |-> IF s.f = "old" THEN "new" ELSE s.f, ren |-> TRUE]
ByName(s, n, d) == [s EXCEPT !.m[n] = d]
ByFile(s, d) == [s EXCEPT !.m[s.f] = d]

\* the metadata move of this copy is durable
MoveDone == rec.ph = "copy" /\ mark.vac /\ newRow

\* and the kernel can prove it, by the copyCommit at "old": observeRollPhase()'s test
Committed == rec.ph = "copy" /\ mark.vac /\ mark.st # None

Init ==
  /\ alive = TRUE /\ booting = FALSE /\ crashes = 0
  /\ \E target \in BOOLEAN :
       /\ phys = [old |-> [o |-> 1, d |-> A], new |-> IF target THEN [o |-> 2, d |-> B] ELSE None]
       /\ specs = {[m |-> [old |-> A, new |-> IF target THEN B ELSE 0], f |-> "old", ren |-> FALSE]}
  /\ mark = [vac |-> FALSE, ino |-> Root, st |-> None]
  /\ newRow = FALSE
  /\ rec = NoRec /\ rsv = FALSE /\ stalled = FALSE /\ rsvNew = FALSE /\ gate = FALSE
  /\ r = [pc |-> "idle", mode |-> "rename", snap |-> None, tgt |-> FALSE, id |-> 0, slot |-> 0]
  /\ cl = [c \in Slots |-> Free] /\ lockH = 0
  /\ u = [pc |-> "idle", n |-> "old", k |-> "write", p |-> FALSE]
  /\ wr = [pc |-> "idle", o |-> 0]
  /\ ops = 0 /\ renamed = FALSE /\ nextO = 3 /\ removedLive = FALSE /\ refused = FALSE

Busy == u.pc # "idle" \/ wr.pc = "open"
Rename == r.mode = "rename"

\* syncSourceReservation(intent): the reservation and its wait go
Unreserve == rsv' = FALSE /\ stalled' = FALSE /\ rsvNew' = FALSE

MarkDone == mark.vac /\ mark.st # None

\* holdReplay(): a local wait, "old" reserved, and "new" for a copy record (FixPending); with
\* FixCommittedTarget not once copyCommitted() proves the move
Hold(rc, done) ==
  /\ rsv' = TRUE /\ stalled' = TRUE
  /\ rsvNew' = (FixPending /\ rc.ph = "copy" /\ ~(FixCommittedTarget /\ done))

\* a step of the rename's own call, or of the replay, fails. The rename: privateFileCopy's catch
\* goes to failedPrivateFile (FixPending), else the error returns. The replay: deferReplay(),
\* whose durable retry may fail too
Fail(keep, done) ==
  IF Rename
  THEN IF FixPending
       THEN r' = [r EXCEPT !.pc = "failed"] /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
       ELSE /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE /\ rsv' = (rsv \/ keep)
            /\ UNCHANGED <<booting, rec, stalled, rsvNew>>
  ELSE /\ rec' \in IF rec.ph = "none" THEN {rec} ELSE {rec, [rec EXCEPT !.retry = TRUE]}
       /\ Hold(rec, done)
       /\ r' = [r EXCEPT !.pc = "done"] /\ booting' = FALSE /\ gate' = FALSE

Done ==
  /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
  /\ booting' = IF Rename THEN booting ELSE FALSE
  /\ specs' = IF Rename THEN {s \in specs : s.ren} ELSE specs

RStart ==
  /\ alive /\ ~booting /\ ~renamed /\ r.pc = "idle" /\ phys["old"] # None /\ ~gate
  /\ FixDrain => ~Busy
  /\ renamed' = TRUE /\ gate' = FixDrain
  /\ r' = [r EXCEPT !.pc = "intend", !.tgt = (phys["new"] # None)]
  /\ specs' = specs \cup {Moved(s) : s \in specs}
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, cl, lockH,
                 u, wr, ops, nextO, removedLive, refused>>

\* intend(): a write that fails may have landed
RIntend ==
  /\ alive /\ r.pc = "intend"
  /\ \/ /\ rec' = [NoRec EXCEPT !.ph = "copy"] /\ r' = [r EXCEPT !.pc = "read"]
        /\ UNCHANGED <<gate, booting, rsv, stalled, rsvNew>>
     \/ /\ rec' = [NoRec EXCEPT !.ph = "copy"]
        /\ IF FixPending THEN r' = [r EXCEPT !.pc = "failed"] /\ UNCHANGED <<gate, rsv>>
           ELSE r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE /\ UNCHANGED rsv
        /\ UNCHANGED <<booting, stalled, rsvNew>>
     \/ Fail(FALSE, MarkDone)
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive, refused>>

\* resumeCopiedTree(): a committed copy only cleans up; otherwise admitReplay() takes
\* PrivateRename.exclusive on both names (FixPending) and precommitCopy() copies again
RReplay ==
  /\ alive /\ r.pc = "rp"
  /\ IF mark.vac /\ mark.st # None
     THEN r' = [r EXCEPT !.pc = "release", !.id = mark.ino] /\ UNCHANGED gate
     ELSE IF mark.vac /\ mark.ino # Root /\ FixCleanupPhase
     THEN r' = [r EXCEPT !.pc = "legacy"] /\ UNCHANGED gate
     ELSE IF FixPending
     THEN /\ ~gate /\ gate' = TRUE
          /\ r' = [r EXCEPT !.pc = IF phys["old"] # None THEN "read" ELSE "drop"]
     ELSE /\ r' = [r EXCEPT !.pc = IF phys["old"] # None THEN "read" ELSE "drop"]
          /\ UNCHANGED gate
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, cl, lockH,
                 u, wr, ops, renamed, nextO, specs, removedLive, refused>>

\* copyBytes(): getFile() of the source. The replay's exclusive admission drains the calls first
RRead ==
  /\ alive /\ r.pc = "read"
  /\ (~Rename /\ FixPending) => ~Busy
  /\ \/ /\ r' = [r EXCEPT !.pc = "write", !.snap = phys["old"]]
        /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
     \/ /\ Rename /\ r' = [r EXCEPT !.pc = "undo"]
        /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
     \/ ~Rename /\ Fail(FALSE, MarkDone)
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive, refused>>

\* the copy lands at "new" in one step. The replay with FixPending (replayCopy()) keeps a
\* file there with the same bytes, publishes into a vacant name, and is EBUSY for anything else
RWrite ==
  /\ alive /\ r.pc = "write"
  /\ \/ /\ (~Rename /\ FixPending) => phys["new"] = None
        /\ phys' = [phys EXCEPT !["new"] = IF @ = None THEN Fresh(r.snap.d) ELSE [@ EXCEPT !.d = r.snap.d]]
        /\ nextO' = IF phys["new"] = None THEN nextO + 1 ELSE nextO
        /\ r' = [r EXCEPT !.pc = "commit"]
        /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
     \/ /\ ~Rename /\ FixPending /\ phys["new"] # None /\ phys["new"].d = r.snap.d
        /\ r' = [r EXCEPT !.pc = "commit"]
        /\ UNCHANGED <<phys, nextO, gate, booting, rec, rsv, stalled, rsvNew>>
     \/ /\ Rename /\ r' = [r EXCEPT !.pc = "undo"]
        /\ UNCHANGED <<phys, nextO, gate, booting, rec, rsv, stalled, rsvNew>>
     \/ ~Rename /\ Fail(FALSE, MarkDone) /\ UNCHANGED <<phys, nextO>>
  /\ UNCHANGED <<alive, crashes, mark, newRow, cl, lockH, u, wr, ops, renamed, specs, removedLive,
                 refused>>

\* the catch of a failed copy: a destination it created goes, then retireIntent() (RRetire)
RUndo ==
  /\ alive /\ r.pc = "undo"
  /\ \/ /\ phys' = IF r.tgt THEN phys ELSE [phys EXCEPT !["new"] = None]
        /\ r' = [r EXCEPT !.pc = "retire"] /\ UNCHANGED gate
     \/ /\ phys' = phys
        /\ IF FixPending THEN r' = [r EXCEPT !.pc = "failed"] /\ UNCHANGED gate
           ELSE r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
  /\ UNCHANGED <<alive, booting, crashes, mark, newRow, rec, rsv, stalled, rsvNew, cl, lockH, u, wr,
                 ops, renamed, nextO, specs, removedLive, refused>>

\* retireIntent(), which drops the reservation (on main only where the kernel holds a wait):
\* RRetire after a failed copy, whose error then reaches failedPrivateFile (FixPending) or the
\* caller; RDrop of a record whose source is gone (replay), or after RPremove (the rename returns)
Retire == /\ rec' = NoRec
          /\ IF FixPending \/ stalled THEN Unreserve ELSE UNCHANGED <<rsv, stalled, rsvNew>>

RRetire ==
  /\ alive /\ r.pc = "retire"
  /\ \/ /\ Retire
        /\ IF FixPending THEN r' = [r EXCEPT !.pc = "failed"] /\ UNCHANGED gate
           ELSE r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
     \/ Fail(FALSE, MarkDone)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO,
                 specs, removedLive, refused>>

RDrop ==
  /\ alive /\ r.pc = "drop"
  /\ \/ Retire /\ Done
     \/ Fail(FALSE, MarkDone) /\ UNCHANGED specs
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO,
                 removedLive, refused>>

\* failedPrivateFile() (FixPending), still inside the exclusive admission: a durable read that
\* finds no record is a plain error and nothing stays reserved; a record, or a read that fails,
\* goes through deferReplay() (whose own read and write may fail) and the call is EINPROGRESS
RFailed ==
  /\ alive /\ r.pc = "failed"
  /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
  /\ \/ rec = NoRec /\ rec' = rec /\ Unreserve
     \/ /\ rec # NoRec /\ Hold(rec, MarkDone)
        /\ rec' \in {rec, [rec EXCEPT !.retry = TRUE]}
     \/ rec = NoRec /\ rec' = rec /\ rsv' = TRUE /\ stalled' = TRUE /\ rsvNew' = TRUE
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO,
                 specs, removedLive, refused>>

\* commitPrivateCopy(): meta.get([from, to]), then meta.move unless that was done. A move that
\* throws may have landed; the rename (onFileCommit, FixPending) then rereads and goes on if it did
RCommit ==
  /\ alive /\ r.pc = "commit"
  /\ LET Next1 == IF FixCleanupPhase THEN "release" ELSE "premove"
         Mark == [vac |-> TRUE, ino |-> nextO, st |-> IF FixCleanupPhase THEN r.snap ELSE None]
         HasRows == (mark.vac /\ newRow) \/ (ForeignAtCommit /\ Rename)
         Reuse == HasRows /\ ~(Rename /\ FixLiveCommit)
     IN
     \/ /\ Reuse
        /\ r' = [r EXCEPT !.id = mark.ino, !.pc = Next1]
        /\ UNCHANGED <<mark, newRow, nextO, gate, booting, rec, rsv, stalled, rsvNew>>
     \/ /\ ~Reuse
        /\ mark' = Mark /\ newRow' = TRUE /\ nextO' = nextO + 1
        /\ r' = [r EXCEPT !.id = nextO, !.pc = Next1]
        /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
     \/ Fail(FALSE, MarkDone) /\ UNCHANGED <<mark, newRow, nextO>>
     \/ /\ ~Reuse
        /\ mark' = Mark /\ newRow' = TRUE /\ nextO' = nextO + 1
        /\ \/ Fail(FALSE, FixCleanupPhase)
           \/ /\ Rename /\ FixPending /\ FixCleanupPhase
              /\ r' = [r EXCEPT !.id = nextO, !.pc = Next1]
              /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
  /\ UNCHANGED <<alive, crashes, phys, cl, lockH, u, wr, ops, renamed, specs, removedLive, refused>>

\* before FixCleanupPhase: commitPrivateCopy's removePhysical(from, true), then the intent goes
RPremove ==
  /\ alive /\ r.pc = "premove"
  /\ \/ /\ phys' = [phys EXCEPT !["old"] = None]
        /\ removedLive' = (removedLive \/ (phys["old"] # None /\ phys["old"] # r.snap))
        /\ r' = [r EXCEPT !.pc = "drop"]
        /\ UNCHANGED <<gate, booting, rec, rsv, stalled, rsvNew>>
     \/ Fail(FALSE, MarkDone) /\ UNCHANGED <<phys, removedLive>>
  /\ UNCHANGED <<alive, crashes, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO, specs,
                 refused>>

FreeSlot == CHOOSE c \in Slots : cl[c].pc = "free"
HasFree == \E c \in Slots : cl[c].pc = "free"

\* cleanSource(): syncSourceReservation(intent, from), then the lock
Spawn(id, by) ==
  /\ cl' = [cl EXCEPT ![FreeSlot] = [pc |-> "lock", id |-> id, st |-> None, chk |-> 0, by |-> by]]
  /\ rsv' = TRUE

\* releaseSource(): the wait goes and "old" is reserved, the intent becomes cleanup-only (a write
\* that fails may have landed), then cleanSource(). The rename (onFileCommit, FixPending)
\* ignores the failure: it has committed, and returns
RRelease ==
  /\ alive /\ r.pc = "release" /\ HasFree
  /\ \/ /\ rec' = [ph |-> "clean", id |-> r.id, retry |-> FALSE]
        /\ Spawn(r.id, "rename") /\ stalled' = FALSE /\ rsvNew' = FALSE
        /\ r' = [r EXCEPT !.pc = "cleaning", !.slot = FreeSlot]
        /\ UNCHANGED <<gate, booting, specs>>
     \/ /\ rec' \in {rec, [ph |-> "clean", id |-> r.id, retry |-> FALSE]}
        /\ cl' = cl
        /\ IF Rename /\ FixPending
           THEN /\ rsv' = TRUE /\ stalled' = FALSE /\ rsvNew' = FALSE
                /\ Done
           ELSE IF Rename
           THEN /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
                /\ rsv' = TRUE /\ stalled' = FALSE /\ rsvNew' = FALSE
                /\ UNCHANGED <<booting, specs>>
           ELSE /\ Hold(rec', MarkDone) /\ r' = [r EXCEPT !.pc = "done"] /\ booting' = FALSE
                /\ gate' = FALSE
                /\ UNCHANGED specs
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, lockH, u, wr, ops, renamed, nextO,
                 removedLive, refused>>

\* the rename returns once its cleanSource() has (cleanSource catches what removal throws)
RCleaned ==
  /\ alive /\ r.pc = "cleaning" /\ cl[r.slot].pc = "free"
  /\ Done
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, cl, lockH, u, wr,
                 ops, renamed, nextO, removedLive, refused>>

\* the cleanup of slot c
ClLock(c) ==
  /\ alive /\ cl[c].pc = "lock" /\ (FixSerialize => lockH = 0)
  /\ lockH' = (IF FixSerialize THEN c ELSE lockH)
  /\ cl' = [cl EXCEPT ![c].pc = "check"]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, gate, r, u,
                 wr, ops, renamed, nextO, specs, removedLive, refused>>

End(c, keep) ==
  /\ cl' = [cl EXCEPT ![c] = Free]
  /\ lockH' = IF lockH = c THEN 0 ELSE lockH
  /\ IF keep THEN UNCHANGED <<rsv, stalled, rsvNew>> ELSE Unreserve

ClCheck(c) ==
  /\ alive /\ cl[c].pc = "check"
  /\ IF rec.ph = "clean" /\ rec.id = cl[c].id
     THEN /\ cl' = [cl EXCEPT ![c].pc = IF mark.vac /\ mark.ino = cl[c].id THEN "probe" ELSE "retire",
                              ![c].st = mark.st]
          /\ UNCHANGED <<lockH, rsv, stalled, rsvNew>>
     ELSE End(c, FALSE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, gate, r, u, wr, ops, renamed,
                 nextO, specs, removedLive, refused>>

Same(e, st) == PathBound \/ e.o = st.o
Stamped(e, st) == ~FixStamp \/ e.d = st.d

\* removeReserved(): sourceId(from) against the manifest, then removeOne()
ClProbe(c) ==
  /\ alive /\ cl[c].pc = "probe"
  /\ LET e == phys["old"] IN
       cl' = [cl EXCEPT ![c].pc = IF e # None /\ Same(e, cl[c].st) /\ Stamped(e, cl[c].st)
                                  THEN (IF FixStamp THEN "owns" ELSE "remove") ELSE "mark",
                        ![c].chk = e.o]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, gate, r,
                 lockH, u, wr, ops, renamed, nextO, specs, removedLive, refused>>

\* removeChecked(): owns() rereads the mark and the record
ClOwns(c) ==
  /\ alive /\ cl[c].pc = "owns"
  /\ IF mark.vac /\ mark.ino = cl[c].id /\ rec.ph = "clean" /\ rec.id = cl[c].id
     THEN cl' = [cl EXCEPT ![c].pc = "recheck"] /\ UNCHANGED <<lockH, rsv, stalled, rsvNew>>
     ELSE End(c, TRUE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, gate, r, u, wr, ops, renamed,
                 nextO, specs, removedLive, refused>>

ClRecheck(c) ==
  /\ alive /\ cl[c].pc = "recheck"
  /\ LET e == phys["old"] IN
       IF e = None THEN cl' = [cl EXCEPT ![c].pc = "mark"] /\ UNCHANGED <<lockH, rsv, stalled, rsvNew>>
       ELSE IF (PathBound \/ e.o = cl[c].chk) /\ Stamped(e, cl[c].st)
       THEN cl' = [cl EXCEPT ![c].pc = "remove"] /\ UNCHANGED <<lockH, rsv, stalled, rsvNew>>
       ELSE End(c, TRUE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, gate, r, u, wr, ops, renamed,
                 nextO, specs, removedLive, refused>>

\* remove(): by path where PathBound, else the conditional removal of the memory and SQLite roots
ClRemove(c) ==
  /\ alive /\ cl[c].pc = "remove"
  /\ LET e == phys["old"] IN
       \/ /\ e # None
          /\ PathBound \/ (e.o = cl[c].chk /\ Stamped(e, cl[c].st))
          /\ phys' = [phys EXCEPT !["old"] = None]
          /\ removedLive' = (removedLive \/ e # cl[c].st)
          /\ cl' = [cl EXCEPT ![c].pc = "mark"] /\ UNCHANGED <<lockH, rsv, stalled, rsvNew>>
       \/ /\ e = None /\ cl' = [cl EXCEPT ![c].pc = "mark"]
          /\ UNCHANGED <<phys, removedLive, lockH, rsv, stalled, rsvNew>>
       \/ End(c, TRUE) /\ UNCHANGED <<phys, removedLive>>
  /\ UNCHANGED <<alive, booting, crashes, mark, newRow, rec, gate, r, u, wr, ops, renamed, nextO,
                 specs, refused>>

ClMark(c) ==
  /\ alive /\ cl[c].pc = "mark"
  /\ \/ /\ IF mark.vac /\ mark.ino = cl[c].id
           THEN mark' = [vac |-> TRUE, ino |-> nextO, st |-> None] /\ nextO' = nextO + 1
           ELSE UNCHANGED <<mark, nextO>>
        /\ cl' = [cl EXCEPT ![c].pc = "retire"] /\ UNCHANGED <<lockH, rsv, stalled, rsvNew>>
     \/ End(c, TRUE) /\ UNCHANGED <<mark, nextO>>
  /\ UNCHANGED <<alive, booting, crashes, phys, newRow, rec, gate, r, u, wr, ops, renamed, specs,
                 removedLive, refused>>

ClRetire(c) ==
  /\ alive /\ cl[c].pc = "retire"
  /\ \/ rec' = NoRec /\ End(c, FALSE)
     \/ rec' = rec /\ End(c, TRUE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, gate, r, u, wr, ops, renamed, nextO,
                 specs, removedLive, refused>>

Retrying == \E c \in Slots : cl[c].pc # "free" /\ cl[c].by = "retry"
Idle == r.pc \in {"idle", "done"}

\* a nudged replay: replayWithLock() from retrySource()
Nudge ==
  r' = [r EXCEPT !.pc = "rp", !.mode = "nudge", !.snap = None, !.slot = 0]

Remove(n) ==
  /\ phys[n] # None
  /\ phys' = [phys EXCEPT ![n] = None]
  /\ specs' = {ByName(s, n, 0) : s \in specs}
  /\ mark' = IF n = "old" THEN [vac |-> FALSE, ino |-> 0, st |-> None] ELSE mark
  /\ newRow' = IF n = "new" THEN FALSE ELSE newRow
  /\ nextO' = nextO

Write(n) ==
  /\ phys' = [phys EXCEPT ![n] = IF @ = None THEN [o |-> nextO, d |-> nextO + 1]
                                 ELSE [@ EXCEPT !.d = nextO]]
  /\ nextO' = IF phys[n] = None THEN nextO + 2 ELSE nextO + 1
  /\ specs' = {ByName(s, n, IF phys[n] = None THEN nextO + 1 ELSE nextO) : s \in specs}
  /\ mark' = IF n = "old" /\ phys[n] = None THEN [mark EXCEPT !.vac = FALSE, !.st = None] ELSE mark
  /\ newRow' = IF n = "new" /\ phys[n] = None THEN FALSE ELSE newRow

Blocks(n) == (n = "old" /\ rsv) \/ (n = "new" /\ rsvNew)

\* what FixPending promises a call that starts now: it is not EBUSY once the record is retired,
\* nor, for "new", once the copy has committed
Promised(n) == FixPending /\ (rec = NoRec \/ (n = "new" /\ MoveDone))
Waits == stalled \/ rec.retry

\* writeFile(n) or rm(n): privateOp -> gate.enter, reservedOp(), then the call.
\* For a reserved name, retrySource(): a cleanup record is cleaned (one attempt in flight); a
\* committed copy (FixPending: observeRollPhase) loses its wait, and so "new" its reservation,
\* and is nudged; a record with a wait is nudged; anything else loses its reservation.
\* For another name, refreshReservation() does the same without the attempts
UStart(n, k) ==
  /\ alive /\ ~booting /\ u.pc = "idle" /\ ops < MaxOps /\ ~gate
  /\ ops' = ops + 1
  /\ IF Blocks(n)
     THEN /\ u' = [pc |-> "busy", n |-> n, k |-> k, p |-> Promised(n)]
          /\ IF rec.ph = "clean"
             THEN /\ stalled' = FALSE /\ rsvNew' = FALSE
                  /\ IF ~Retrying /\ HasFree THEN Spawn(rec.id, "retry") /\ UNCHANGED r
                     ELSE UNCHANGED <<r, cl, rsv>>
             ELSE IF FixPending /\ Committed
             THEN /\ stalled' = FALSE /\ rsvNew' = FALSE
                  /\ \/ Idle /\ Nudge /\ UNCHANGED <<cl, rsv>>
                     \/ UNCHANGED <<r, cl, rsv>>
             ELSE IF rec.ph # "none" /\ Waits
             THEN /\ \/ Idle /\ Nudge /\ UNCHANGED <<cl, rsv, stalled, rsvNew>>
                     \/ UNCHANGED <<r, cl, rsv, stalled, rsvNew>>
             ELSE Unreserve /\ UNCHANGED <<r, cl>>
          /\ UNCHANGED <<phys, nextO, specs, mark, newRow>>
     ELSE /\ IF ~rsv THEN UNCHANGED <<rsv, stalled, rsvNew>>
             ELSE IF rec.ph = "clean" \/ (FixPending /\ Committed)
             THEN rsv' = rsv /\ stalled' = FALSE /\ rsvNew' = FALSE
             ELSE IF rec.ph # "none" /\ Waits THEN UNCHANGED <<rsv, stalled, rsvNew>>
             ELSE Unreserve
          /\ u' = [pc |-> "call", n |-> n, k |-> k, p |-> Promised(n)]
          /\ UNCHANGED <<r, cl, phys, nextO, specs, mark, newRow>>
  /\ UNCHANGED <<alive, booting, crashes, rec, gate, lockH, wr, renamed, removedLive, refused>>

\* the call goes on: EBUSY while the name is reserved, else its write lands, or fails
UEnd ==
  /\ alive /\ u.pc # "idle"
  /\ u' = [u EXCEPT !.pc = "idle"]
  /\ IF Blocks(u.n)
     THEN /\ refused' = (refused \/ u.p)
          /\ UNCHANGED <<phys, nextO, specs, mark, newRow>>
     ELSE /\ \/ IF u.k = "write" THEN Write(u.n) ELSE Remove(u.n)
             \/ UNCHANGED <<phys, nextO, specs, mark, newRow>>
          /\ UNCHANGED refused
  /\ UNCHANGED <<alive, booting, crashes, rec, rsv, stalled, rsvNew, gate, r, cl, lockH, wr, ops,
                 renamed, removedLive>>

\* writeSession(old) before the rename, and its close
WOpen ==
  /\ alive /\ ~booting /\ wr.pc = "idle" /\ ~renamed /\ ~gate
  /\ phys["old"] # None
  /\ wr' = [pc |-> "open", o |-> phys["old"].o]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, stalled, rsvNew, gate, r,
                 cl, lockH, u, ops, renamed, nextO, specs, removedLive, refused>>

WClose ==
  /\ alive /\ wr.pc = "open"
  /\ wr' = [wr EXCEPT !.pc = "done"]
  /\ IF \E n \in Names : phys[n].o = wr.o
     THEN LET n == CHOOSE x \in Names : phys[x].o = wr.o IN
          \/ /\ phys' = [phys EXCEPT ![n].d = nextO] /\ nextO' = nextO + 1
             /\ specs' = {ByFile(s, nextO) : s \in specs}
          \/ UNCHANGED <<phys, nextO, specs>>
     ELSE UNCHANGED <<phys, nextO, specs>>
  /\ UNCHANGED <<alive, booting, crashes, mark, newRow, rec, rsv, stalled, rsvNew, gate, r, cl,
                 lockH, u, ops, renamed, removedLive, refused>>

\* the tab or process stops: its memory and its calls go, the stores stay
Crash ==
  /\ alive /\ crashes < MaxCrashes
  /\ alive' = FALSE /\ crashes' = crashes + 1 /\ booting' = FALSE
  /\ rsv' = FALSE /\ stalled' = FALSE /\ rsvNew' = FALSE /\ gate' = FALSE /\ lockH' = 0
  /\ cl' = [c \in Slots |-> Free]
  /\ r' = [r EXCEPT !.pc = "done"]
  /\ u' = [u EXCEPT !.pc = "idle"]
  /\ wr' = [wr EXCEPT !.pc = "done"]
  /\ UNCHANGED <<phys, mark, newRow, rec, ops, renamed, nextO, specs, removedLive, refused>>

\* the next boot: reconcile() -> finishRenames(): a record with a retry is held (holdReplay), and
\* replayed now or, still waiting, later; one without is replayed now
Boot ==
  /\ ~alive
  /\ alive' = TRUE
  /\ IF rec.ph = "none"
     THEN UNCHANGED <<booting, r, cl, rsv, stalled, rsvNew>>
     ELSE IF rec.retry
     THEN /\ Hold(rec, MarkDone)
          /\ \/ UNCHANGED <<booting, r, cl>>
             \/ /\ booting' = TRUE
                /\ IF rec.ph = "clean"
                   THEN /\ cl' = [cl EXCEPT ![1] = [Free EXCEPT !.pc = "lock", !.id = rec.id, !.by = "replay"]]
                        /\ r' = [r EXCEPT !.pc = "cleaning", !.mode = "replay", !.slot = 1]
                   ELSE r' = [r EXCEPT !.pc = "rp", !.mode = "replay", !.snap = None, !.slot = 0] /\ cl' = cl
     ELSE /\ booting' = TRUE
          /\ IF rec.ph = "clean"
             THEN /\ cl' = [cl EXCEPT ![1] = [Free EXCEPT !.pc = "lock", !.id = rec.id, !.by = "replay"]]
                  /\ r' = [r EXCEPT !.pc = "cleaning", !.mode = "replay", !.slot = 1]
                  /\ rsv' = TRUE /\ UNCHANGED <<stalled, rsvNew>>
             ELSE r' = [r EXCEPT !.pc = "rp", !.mode = "replay", !.snap = None, !.slot = 0]
                  /\ UNCHANGED <<cl, rsv, stalled, rsvNew>>
  /\ UNCHANGED <<crashes, phys, mark, newRow, rec, gate, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive, refused>>

Next ==
  \/ RStart \/ RIntend \/ RReplay \/ RRead \/ RWrite \/ RUndo \/ RRetire \/ RDrop \/ RFailed \/ RCommit
  \/ RPremove \/ RRelease \/ RCleaned
  \/ \E c \in Slots : ClLock(c) \/ ClCheck(c) \/ ClProbe(c) \/ ClOwns(c) \/ ClRecheck(c)
                      \/ ClRemove(c) \/ ClMark(c) \/ ClRetire(c)
  \/ \E n \in Names, k \in {"write", "rm"} : UStart(n, k)
  \/ UEnd \/ WOpen \/ WClose \/ Crash \/ Boot

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ r.pc \in {"idle", "intend", "rp", "read", "write", "undo", "retire", "drop", "failed", "commit",
               "premove", "release", "cleaning", "legacy", "done"}
  /\ \A c \in Slots : cl[c].pc \in {"free", "lock", "check", "probe", "owns", "recheck", "remove",
                                    "mark", "retire"}
  /\ rec.ph \in {"none", "copy", "clean"}
  /\ u.pc \in {"idle", "busy", "call"}
  /\ lockH \in {0} \cup Slots
  /\ rsvNew => stalled

Settled ==
  /\ alive /\ ~booting /\ Idle /\ ~Busy /\ rec = NoRec /\ ~rsv
  /\ \A c \in Slots : cl[c].pc = "free"

Agree == Settled => [n \in Names |-> phys[n].d] \in {s.m : s \in specs}

NoLiveRemoval == ~removedLive

NoLegacy == r.pc # "legacy"

\* (a) while a copy record is live and not committed, and neither the rename nor a replay holds the
\* exclusive admission, a running kernel refuses writes to both names
PendingBlocks ==
  (alive /\ ~booting /\ ~gate /\ r.pc \notin {"failed"} /\ ~(Rename /\ r.pc \notin {"idle", "done"})
   /\ rec.ph = "copy" /\ ~Committed) => (rsv /\ rsvNew)

\* (b) once the move is durable, "old" stays reserved until its cleanup is done, the replay never
\* copies again, and a call on "new" is not EBUSY; (c) nor is a call once the record is retired
OldProtected ==
  (alive /\ ~booting /\ ~(Rename /\ r.pc \notin {"idle", "done"}) /\ rec # NoRec
   /\ mark.vac /\ newRow) => rsv

NoRecopy == (~Rename /\ r.pc = "write") => ~(mark.vac /\ newRow)

Writable == ~refused

OwnLiveCommit ==
  (Rename /\ r.pc \in {"release", "premove"}) => (mark.vac /\ newRow /\ r.id = mark.ino)
====
