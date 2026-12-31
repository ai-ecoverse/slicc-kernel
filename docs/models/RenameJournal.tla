---- MODULE RenameJournal ----
(* The journal of a copy-fallback rename on a private root, and its recovery at the next boot:
   OpfsFs.privateCopy in src/fs/opfs.ts and what it calls, with the cleanup of the old source in
   src/fs/rename-cleanup.ts and the admission of src/fs/private-rename.ts.

   One file, at "old", is renamed to "new" (where a file may already be) by one kernel, on a root
   with no peer transport (no channel: Node, a local folder, a Durable Object). The file's handle has
   no native move(), so the rename copies it (usePrivateCopy throws PRIVATE_COPY, privateOp takes
   PrivateRename.exclusive). A kernel is one boot: its tab or process may stop at any step, and the
   next boot runs reconcile(), which replays what the journal holds before the kernel serves any
   call. The orphan-pass name index for shared-root creates (DepartingCreate) does not select
   records or change these private replay steps. Steps, each an await of the code; most may fail with an I/O error:
     RStart        PrivateRename.exclusive: waits for the calls in flight on the two names (drain)
                   and admits no new ones until the rename returns
     RIntend       intend(): the intent record {from, to, root, privateCopy} in the meta store
     RRead/RWrite  duplicate() -> copyBytes(): getFile() of the source, then getFileHandle(create),
                   createWritable, write, close at "new", which replaces its bytes in one step.
                   A failure is undone by privateCopy's catch: a "new" it created is removed
                   (RUndo), then retireIntent() (RDrop). Before the copy the row at "new" gets the
                   owner and mode of the source, and the undo takes them back (hand, retract); no
                   step here reads them (FileRights, FolderRights)
     RCommit       meta.move, which leaves at "old" a vacated mark with a new inode, rights that
                   close it, and the copy's manifest (copyCommit: the stamp of the source as copyBytes read it). The rename's
                   commitPrivateFile() always moves (FixOwnMove); a move that throws may have
                   landed, and ownCommit() rereads both rows and goes on only for this attempt's
                   mark and destination inode (FixLiveCommit), else the error returns. The
                   replay's commitPrivateCopy() reads both rows first and moves unless that was done
     RRelease      releaseSource(), for the rename the same steps in commitPrivateFile(): the
                   in-memory reservation of "old" (syncSourceReservation), then the intent becomes
                   cleanup-only (sourceCleanup = the mark's inode). If that write throws after it
                   landed, the rename rereads the record (ownCleanup) and goes on (FixLiveCommit);
                   a refused write, or one it cannot read back, returns the error (Leftover)
     Cl*           cleanSource(), slot c: the per-intent lock (ClLock: localCleanup, and a Web Lock
                   where there is one), the record and the mark (ClCheck), removeReserved() ->
                   removeOne() opens the source and compares it with the manifest (ClProbe),
                   removeChecked() rereads the mark and the record (ClOwns), reopens and compares
                   again (ClRecheck) and removes (ClRemove); then the mark gets a new inode (ClMark),
                   the intent is retired and the reservation dropped (ClRetire). A failed or refused
                   removal keeps the record and the reservation
     RCleaned      the rename returns once its cleanSource() has
     UStart/UEnd   writeFile or rm by name from a program: gate.enter, reservedOp(), the call. For
                   the reserved name reservedOp retries (retrySource: cleanSource() for a cleanup
                   record, one attempt in flight; a nudge of a deferred replay; or the reservation
                   dropped when the record has no cleanup phase), and the call is EBUSY (or
                   ENOSPC, if the last try found no room: refusal) while the name stays reserved; for the other name it drops a reservation whose record has
                   no cleanup phase and no retry
     WOpen/WClose  a write session on the file, opened at "old" before the rename, and its close
     Crash         the kernel stops: its memory and calls go, OPFS and the meta store stay
     Boot/RReplay  reconcile() -> finishRenames() -> replayWithLock() -> finishRename() ->
                   replayRecord(): a cleanup record runs cleanSource(); a copy record runs
                   resumeCopiedTree(): a mark with this intent's copyCommit only releases the source,
                   a source still there is copied and committed again (RRead on), and a gone source
                   retires the record. A replay that fails is deferred (deferReplay(): the retry on
                   the record, holdReplay() reserves the source) and later nudged by a call on it, or
                   by a count that waits for it (halfMoved(), as a call that ends in EBUSY here)

   Promises:
     Agree          once nothing is in flight and the journal and reservations are empty, each name
                    holds what the calls that returned say: a write that returned is there, and a
                    rename that returned moved the file; one that failed or was cut short by a stop
                    may have moved it or not, but nothing written since is undone
     OwnLiveCommit  a rename does not fail once its own move and cleanup-only write have both
                    landed where it can read them back
     NoFalseSuccess a rename that returns success issued the move that committed it, not another
                    rename's marker
     NoLiveRemoval  cleanup removes only the copy's source, with the bytes the manifest recorded
     NoLegacy       the replay of these records never takes the legacy path (oldCopy)

   The fixes, each a constant. RenameJournal.cfg has them all, as main does; each
   RenameJournalBroken<Fix>.cfg is main without that fix and must break:
     FixDrain        the copy drains the calls in flight on its names and admits none until it
                     returns (#2125, fb0d79c6)
     FixCleanupPhase after the commit the intent becomes cleanup-only and the old name reserved
                     before anything is removed, and the replay of a committed copy only cleans up
                     (#2153, 40bc155e). Without it commitPrivateCopy removed the source by name
                     (RPremove) and retired the intent, and the replay copied a source that was still
                     there over the destination again
     FixStamp        cleanup removes the source only while it is the entry the copy recorded, by
                     size, mtime and version (#2153, c61c4fa6); without it, whatever is at the name
     FixSerialize    cleanups of one intent run one at a time: localCleanup in a realm, the Web Lock
                     across tabs (#2253, ce7e157b); without it a nudged replay's cleanup and a
                     conflicting call's retry of it overlap
     FixLiveCommit   a file rename whose move or cleanup-only write landed but threw reads it back
                     and goes on (#2424): by the vacated generation, intent, destination path and
                     inode, or by the record's sourceCleanup. Without it (main) the rename reports
                     the error after it moved the file, and breaks OwnLiveCommit
     FixOwnMove      the live file rename issues its own move and never takes commitPrivateCopy's
                     shortcut (#2424). Without it (main), with Foreign, a marker left by another
                     rename passes for this one's commit: the rename returns without moving, and
                     breaks NoFalseSuccess
   Assumptions, each a constant:
     PathBound       identity is by path, as Chrome's getUniqueId(), isSameEntry() and remove() are:
                     an entry recreated at the name passes the id checks, and remove() removes what is
                     at the name when it runs. TRUE everywhere, the weaker case: the memory and SQLite
                     roots compare object identity and remove conditionally
     Leftover        a failed rename call can leave its copy record without a cleanup phase live in
                     the running kernel: the undo or its retire fails, the commit fails, or the
                     release write fails; and a replay's copy or commit can fail and be deferred.
                     RenameJournal.cfg has it FALSE. RenameJournalBrokenLeftover.cfg is main with it:
                     nothing reserves "new" (nor "old", once a call drops the reservation), a write
                     there returns, and the next replay copies the source over the destination,
                     undoing what was written since, or rolls the failed rename forward over the
                     target. A move or cleanup-only write that landed but cannot be read back, and a
                     refused cleanup-only write, are such failures too. Open in #2424.
                     RenameJournalLeftover.cfg holds with it: cleanup still removes nothing live,
                     and no rename returns success for a move it did not issue.
                     RenameJournalBrokenStamp.cfg needs it to break
     Foreign         at the start "old" holds a vacated marker of another rename, with the file's
                     stamp, and the row at "new" carries its inode. Only without stops
                     (RenameJournalForeign.cfg): what a replay does with a foreign marker is not
                     modelled

   Not modelled: directories, the coordinated copy of a root with peers and its handshake, the
   staged swap over an empty directory, legacy records (oldCopy, recoverLegacyTree), the drain's
   500 ms timeout (EBUSY, no effect), the replay's backoff, a failed restamp() after the commit
   (its error returns, as before: the rename may have moved the file), and edits of the same size within one
   clock tick (the stamp tells every write apart here). Every kernel on the root runs this
   protocol: a pass says nothing about an older kernel, or any other writer, on the same root. A
   private root has one kernel at a time; the calls of a boot that stopped do not run on.

   Bounds: one rename, MaxOps calls by name, one write session, MaxCrashes stops, a file at "new"
   or none. RenameJournal.cfg: MaxOps = 4, MaxCrashes = 3 (3.2 M states, 12 s on one core);
   RenameJournalLeftover.cfg: 3 and 2; RenameJournalForeign.cfg: 4 and 0. Each Broken
   configuration has the fewest that break it. MaxOps = 6 with MaxCrashes = 4 holds too (34 M
   states, 3.5 GB, two minutes on one core), the Leftover configuration at 5 and 3 (24 M states,
   2.2 GB, 86 s) and the Foreign one at 6 (0.8 M states): run those by hand after changing the
   model. No symmetry: the names and the cleanup slots play different parts.

   Code (compared with this model; `npm run models -- --stamp RenameJournal` after comparing again):
     src/fs/opfs.ts OpfsFs.privateOp d5741eaf
     src/fs/opfs.ts OpfsFs.usePrivateCopy 8736f574
     src/fs/opfs.ts OpfsFs.moveTo d0aa207d
     src/fs/opfs.ts OpfsFs.privateCopy 3305e19f
     src/fs/opfs.ts OpfsFs.commitPrivateFile 6524b9ed
     src/fs/opfs.ts OpfsFs.ownCommit 0774ed9d
     src/fs/opfs.ts OpfsFs.ownCleanup 261d07ef
     src/fs/opfs.ts OpfsFs.commitPrivateCopy 6e835c13
     src/fs/opfs.ts OpfsFs.retireIntent 98aae301
     src/fs/opfs.ts OpfsFs.releaseSource 91d5bae7
     src/fs/opfs.ts OpfsFs.removeReserved d6b33e1a
     src/fs/opfs.ts OpfsFs.cleanSource 2579776e
     src/fs/opfs.ts OpfsFs.duplicate fa37f0d9
     src/fs/opfs.ts OpfsFs.copyBytes 0c6a6240
     src/fs/opfs.ts OpfsFs.deferReplay 63dc52ca
     src/fs/opfs.ts OpfsFs.nudgeReplay 721d1f0e
     src/fs/opfs.ts OpfsFs.retrySource 199dc525
     src/fs/opfs.ts OpfsFs.syncSourceReservation d5f850c4
     src/fs/opfs.ts OpfsFs.reservedOp 2e58ec75
     src/fs/opfs.ts OpfsFs.intend e5bc16e5
     src/fs/opfs.ts OpfsFs.finishRenames 8a7725bd
     src/fs/opfs.ts OpfsFs.replayWithLock 5362b0b7
     src/fs/opfs.ts OpfsFs.finishRename f70a382e
     src/fs/opfs.ts OpfsFs.replayRecord 0ec0f594
     src/fs/opfs.ts OpfsFs.resumeCopiedTree c6b99be4
     src/fs/opfs.ts OpfsFs.reconcile e710b8b9
     src/fs/rename-cleanup.ts localCleanup 0009d9c7
     src/fs/rename-cleanup.ts removeChecked ef04b02f
     src/fs/rename-cleanup.ts removeOne c342bcb5
     src/fs/rename-cleanup.ts removeCopied 14fcbce2
     src/fs/rename-cleanup.ts copiedEntry 30cadfa3
     src/fs/rename-manifest.ts RenameManifest.marker 3cd5bc3a
     src/fs/private-rename.ts PrivateRename.enter 3c402b75
     src/fs/private-rename.ts PrivateRename.drain 098cd253
     src/fs/private-rename.ts PrivateRename.exclusive 0071232d
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS MaxOps, MaxCrashes, FixDrain, FixCleanupPhase, FixStamp, FixSerialize, FixLiveCommit,
          FixOwnMove, PathBound, Leftover, Foreign

ASSUME Foreign => MaxCrashes = 0

Names == {"old", "new"}
Slots == {1, 2}
A == 1
B == 2
Root == 1
None == [o |-> 0, d |-> 0]
NoRec == [ph |-> "none", id |-> 0, retry |-> FALSE]
Free == [pc |-> "free", id |-> 0, st |-> None, chk |-> 0, by |-> "none"]
Ghost == 1000

VARIABLES
  alive,      \* the kernel runs
  booting,    \* its reconcile() has not returned: no call is served
  crashes,
  phys,       \* phys[n]: the entry at name n, [o: object, d: its bytes], None when there is none
  mark,       \* the row at "old": [vac: vacated, ino, st: the copyCommit manifest's stamp]
  newRow,     \* the row at "new" carries the source's inode (the commit moved it there)
  rec,        \* the intent record: none, copy, or clean (sourceCleanup = id); retry when deferred
  rsv,        \* the kernel's reservation of "old" (pendingSources)
  gate,       \* PrivateRename.exclusive's barrier on the two names
  r,          \* the rename, or the replay of its record
  cl,         \* cleanSource() calls in flight
  lockH,      \* the slot holding the per-intent cleanup lock, 0 for none
  u,          \* a write by name
  wr,         \* the write session on the file
  ops,        \* writes by name started
  renamed,    \* the rename was called
  nextO,      \* next object, inode and bytes value
  specs,      \* what the returned calls allow: [m: name -> bytes (0: none), f: the file's name, ren]
  removedLive \* cleanup removed an entry that was not the copy's source

vars == <<alive, booting, crashes, phys, mark, newRow, rec, rsv, gate, r, cl, lockH, u, wr, ops,
          renamed, nextO, specs, removedLive>>

Fresh(n) == [o |-> nextO, d |-> n]

\* the rename applied to a world it may have run in
Moved(s) == [m |-> [old |-> 0, new |-> s.m["old"]],
             f |-> IF s.f = "old" THEN "new" ELSE s.f, ren |-> TRUE]
ByName(s, n, d) == [s EXCEPT !.m[n] = d]
ByFile(s, d) == [s EXCEPT !.m[s.f] = d]

Init ==
  /\ alive = TRUE /\ booting = FALSE /\ crashes = 0
  /\ \E target \in BOOLEAN :
       /\ phys = [old |-> [o |-> 1, d |-> A], new |-> IF target THEN [o |-> 2, d |-> B] ELSE None]
       /\ specs = {[m |-> [old |-> A, new |-> IF target THEN B ELSE 0], f |-> "old", ren |-> FALSE]}
  /\ mark = IF Foreign THEN [vac |-> TRUE, ino |-> Ghost, st |-> [o |-> 1, d |-> A]]
            ELSE [vac |-> FALSE, ino |-> Root, st |-> None]
  /\ newRow = Foreign
  /\ rec = NoRec /\ rsv = FALSE /\ gate = FALSE
  /\ r = [pc |-> "idle", mode |-> "rename", snap |-> None, tgt |-> FALSE, id |-> 0, slot |-> 0,
          lost |-> FALSE, won |-> FALSE, moved |-> FALSE]
  /\ cl = [c \in Slots |-> Free] /\ lockH = 0
  /\ u = [pc |-> "idle", n |-> "old", k |-> "write"]
  /\ wr = [pc |-> "idle", o |-> 0]
  /\ ops = 0 /\ renamed = FALSE /\ nextO = 3 /\ removedLive = FALSE

Busy == u.pc # "idle" \/ wr.pc = "open"

\* a step of the rename's own call, or of the replay; failures end it
Rename == r.mode = "rename"
Fail(ok, keep) ==
  /\ ok
  /\ IF Rename
     THEN /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE /\ rsv' = (rsv \/ keep)
          /\ UNCHANGED <<booting, rec>>
     \* deferReplay(): the retry on the record (its own failure is ignored), holdReplay()
     ELSE /\ rec' = IF rec.ph = "none" THEN rec ELSE [rec EXCEPT !.retry = TRUE]
          /\ rsv' = TRUE
          /\ r' = [r EXCEPT !.pc = "done"] /\ booting' = FALSE
          /\ UNCHANGED gate

Done ==
  /\ r' = [r EXCEPT !.pc = "done", !.won = (r.won \/ Rename)] /\ gate' = FALSE
  /\ booting' = IF Rename THEN booting ELSE FALSE
  /\ specs' = IF Rename THEN {s \in specs : s.ren} ELSE specs

RStart ==
  /\ alive /\ ~booting /\ ~renamed /\ r.pc = "idle" /\ phys["old"] # None
  /\ FixDrain => ~Busy
  /\ renamed' = TRUE /\ gate' = FixDrain
  /\ r' = [r EXCEPT !.pc = "intend", !.tgt = (phys["new"] # None)]
  /\ specs' = specs \cup {Moved(s) : s \in specs}
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, cl, lockH, u, wr, ops,
                 nextO, removedLive>>

RIntend ==
  /\ alive /\ r.pc = "intend"
  /\ \/ /\ rec' = [NoRec EXCEPT !.ph = "copy"] /\ r' = [r EXCEPT !.pc = "read"]
        /\ UNCHANGED <<gate, booting, rsv>>
     \/ Fail(TRUE, FALSE)
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive>>

\* resumeCopiedTree(): what the replay of a copy record does
RReplay ==
  /\ alive /\ r.pc = "rp"
  /\ IF mark.vac /\ mark.st # None
     THEN r' = [r EXCEPT !.pc = "release", !.id = mark.ino]
     ELSE IF mark.vac /\ mark.ino # Root /\ FixCleanupPhase
     THEN r' = [r EXCEPT !.pc = "legacy"]
     ELSE IF phys["old"] # None
     THEN r' = [r EXCEPT !.pc = "read"]
     ELSE r' = [r EXCEPT !.pc = "drop"]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, gate, cl, lockH, u, wr,
                 ops, renamed, nextO, specs, removedLive>>

RRead ==
  /\ alive /\ r.pc = "read"
  /\ \/ /\ r' = [r EXCEPT !.pc = "write", !.snap = phys["old"]]
        /\ UNCHANGED <<gate, booting, rsv, rec>>
     \/ /\ Rename /\ r' = [r EXCEPT !.pc = "undo"] /\ UNCHANGED <<gate, booting, rsv, rec>>
     \/ ~Rename /\ Fail(Leftover, FALSE)
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive>>

RWrite ==
  /\ alive /\ r.pc = "write"
  /\ \/ /\ phys' = [phys EXCEPT !["new"] = IF @ = None THEN Fresh(r.snap.d) ELSE [@ EXCEPT !.d = r.snap.d]]
        /\ nextO' = IF phys["new"] = None THEN nextO + 1 ELSE nextO
        /\ r' = [r EXCEPT !.pc = "commit"]
        /\ UNCHANGED <<gate, booting, rsv, rec>>
     \/ /\ Rename /\ r' = [r EXCEPT !.pc = "undo"] /\ UNCHANGED <<phys, nextO, gate, booting, rsv, rec>>
     \/ ~Rename /\ Fail(Leftover, FALSE) /\ UNCHANGED <<phys, nextO>>
  /\ UNCHANGED <<alive, crashes, mark, newRow, cl, lockH, u, wr, ops, renamed, specs, removedLive>>

\* privateCopy's catch: a destination it created goes
RUndo ==
  /\ alive /\ r.pc = "undo"
  /\ \/ /\ phys' = IF r.tgt THEN phys ELSE [phys EXCEPT !["new"] = None]
        /\ r' = [r EXCEPT !.pc = "drop"]
     \/ Leftover /\ phys' = phys /\ r' = [r EXCEPT !.pc = "done"]
  /\ gate' = IF r'.pc = "done" THEN FALSE ELSE gate
  /\ UNCHANGED <<alive, booting, crashes, mark, newRow, rec, rsv, cl, lockH, u, wr, ops, renamed,
                 nextO, specs, removedLive>>

\* retireIntent() after a failed copy (rename), or of a record whose source is gone (replay)
RDrop ==
  /\ alive /\ r.pc = "drop"
  /\ \/ /\ rec' = NoRec
        /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
        /\ booting' = IF Rename THEN booting ELSE FALSE
     \/ Fail(Leftover, FALSE)
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, rsv, cl, lockH, u, wr, ops, renamed, nextO,
                 specs, removedLive>>

\* the move: the replay's commitPrivateCopy() skips it when both rows show it done, the rename's
\* commitPrivateFile() never does (FixOwnMove). A move that throws may have landed: the rename
\* rereads it (ownCommit) and goes on (FixLiveCommit), or returns the error; a reread that fails
\* returns it too (Leftover). lost: the rename failed though the move it can read back landed
Shortcut == mark.vac /\ newRow /\ ~(Rename /\ FixOwnMove)
RCommit ==
  /\ alive /\ r.pc = "commit"
  /\ LET landed == [vac |-> TRUE, ino |-> nextO, st |-> IF FixCleanupPhase THEN r.snap ELSE None]
         after == IF FixCleanupPhase THEN "release" ELSE "premove"
     IN \/ /\ Shortcut
           /\ r' = [r EXCEPT !.id = mark.ino, !.pc = after]
           /\ UNCHANGED <<mark, newRow, nextO, gate, booting, rsv, rec>>
        \/ /\ ~Shortcut
           /\ mark' = landed /\ newRow' = TRUE /\ nextO' = nextO + 1
           /\ r' = [r EXCEPT !.id = nextO, !.pc = after, !.moved = (r.moved \/ Rename)]
           /\ UNCHANGED <<gate, booting, rsv, rec>>
        \/ Fail(Leftover, FALSE) /\ UNCHANGED <<mark, newRow, nextO>>
        \/ /\ Rename /\ FixCleanupPhase /\ ~Shortcut
           /\ mark' = landed /\ newRow' = TRUE /\ nextO' = nextO + 1
           /\ UNCHANGED <<booting, rsv, rec>>
           /\ \/ /\ FixLiveCommit /\ UNCHANGED gate
                 /\ r' = [r EXCEPT !.id = nextO, !.pc = "release", !.moved = TRUE]
              \/ /\ ~FixLiveCommit /\ gate' = FALSE
                 /\ r' = [r EXCEPT !.pc = "done", !.lost = TRUE, !.moved = TRUE]
              \/ /\ Leftover /\ gate' = FALSE
                 /\ r' = [r EXCEPT !.pc = "done", !.moved = TRUE]
  /\ UNCHANGED <<alive, crashes, phys, cl, lockH, u, wr, ops, renamed, specs, removedLive>>

\* before FixCleanupPhase: commitPrivateCopy's removePhysical(from, true), then the intent goes
RPremove ==
  /\ alive /\ r.pc = "premove"
  /\ \/ /\ phys' = [phys EXCEPT !["old"] = None]
        /\ removedLive' = (removedLive \/ (phys["old"] # None /\ phys["old"] # r.snap))
        /\ r' = [r EXCEPT !.pc = "drop"]
        /\ UNCHANGED <<gate, booting, rsv, rec>>
     \/ Fail(TRUE, FALSE) /\ UNCHANGED <<phys, removedLive>>
  /\ UNCHANGED <<alive, crashes, mark, newRow, cl, lockH, u, wr, ops, renamed, nextO, specs>>

FreeSlot == CHOOSE c \in Slots : cl[c].pc = "free"
HasFree == \E c \in Slots : cl[c].pc = "free"

\* cleanSource(): syncSourceReservation(intent, from), then the lock
Spawn(id, by) ==
  /\ cl' = [cl EXCEPT ![FreeSlot] = [pc |-> "lock", id |-> id, st |-> None, chk |-> 0, by |-> by]]
  /\ rsv' = TRUE

\* releaseSource(): the reservation, the cleanup-only intent, then cleanSource(). The rename's
\* cleanup-only write may land and throw: it rereads the record (ownCleanup) and goes on
\* (FixLiveCommit), or returns the error; a reread that fails returns it too (Leftover)
RRelease ==
  /\ alive /\ r.pc = "release" /\ HasFree
  /\ \/ /\ rec' = [ph |-> "clean", id |-> r.id, retry |-> FALSE]
        /\ Spawn(r.id, "rename")
        /\ r' = [r EXCEPT !.pc = "cleaning", !.slot = FreeSlot]
        /\ UNCHANGED <<gate, booting>>
     \/ Fail(~Rename \/ Leftover, TRUE) /\ cl' = cl
     \/ /\ Rename /\ rec' = [ph |-> "clean", id |-> r.id, retry |-> FALSE]
        /\ \/ /\ FixLiveCommit /\ Spawn(r.id, "rename")
              /\ r' = [r EXCEPT !.pc = "cleaning", !.slot = FreeSlot]
              /\ UNCHANGED <<gate, booting>>
           \/ /\ ~FixLiveCommit /\ cl' = cl /\ rsv' = TRUE
              /\ r' = [r EXCEPT !.pc = "done", !.lost = TRUE] /\ gate' = FALSE
              /\ UNCHANGED booting
           \/ /\ Leftover /\ cl' = cl /\ rsv' = TRUE
              /\ r' = [r EXCEPT !.pc = "done"] /\ gate' = FALSE
              /\ UNCHANGED booting
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive>>

\* the rename returns once its cleanSource() has (cleanSource catches what removal throws)
RCleaned ==
  /\ alive /\ r.pc = "cleaning" /\ cl[r.slot].pc = "free"
  /\ Done
  /\ UNCHANGED <<alive, crashes, phys, mark, newRow, rec, rsv, cl, lockH, u, wr, ops, renamed,
                 nextO, removedLive>>

\* the cleanup of slot c
ClLock(c) ==
  /\ alive /\ cl[c].pc = "lock" /\ (FixSerialize => lockH = 0)
  /\ lockH' = (IF FixSerialize THEN c ELSE lockH)
  /\ cl' = [cl EXCEPT ![c].pc = "check"]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, gate, r, u, wr, ops,
                 renamed, nextO, specs, removedLive>>

End(c, keep) ==
  /\ cl' = [cl EXCEPT ![c] = Free]
  /\ lockH' = IF lockH = c THEN 0 ELSE lockH
  /\ rsv' = IF keep THEN rsv ELSE FALSE

ClCheck(c) ==
  /\ alive /\ cl[c].pc = "check"
  /\ IF rec.ph = "clean" /\ rec.id = cl[c].id
     THEN /\ cl' = [cl EXCEPT ![c].pc = IF mark.vac /\ mark.ino = cl[c].id THEN "probe" ELSE "retire",
                              ![c].st = mark.st]
          /\ UNCHANGED <<lockH, rsv>>
     ELSE End(c, FALSE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, gate, r, u, wr, ops, renamed,
                 nextO, specs, removedLive>>

Same(e, st) == PathBound \/ e.o = st.o
Stamped(e, st) == ~FixStamp \/ e.d = st.d

\* removeReserved(): sourceId(from) against the manifest, then removeOne()
ClProbe(c) ==
  /\ alive /\ cl[c].pc = "probe"
  /\ LET e == phys["old"] IN
       cl' = [cl EXCEPT ![c].pc = IF e # None /\ Same(e, cl[c].st) /\ Stamped(e, cl[c].st)
                                  THEN (IF FixStamp THEN "owns" ELSE "remove") ELSE "mark",
                        ![c].chk = e.o]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, gate, r, lockH, u, wr, ops,
                 renamed, nextO, specs, removedLive>>

\* removeChecked(): owns() rereads the mark and the record
ClOwns(c) ==
  /\ alive /\ cl[c].pc = "owns"
  /\ IF mark.vac /\ mark.ino = cl[c].id /\ rec.ph = "clean" /\ rec.id = cl[c].id
     THEN cl' = [cl EXCEPT ![c].pc = "recheck"] /\ UNCHANGED <<lockH, rsv>>
     ELSE End(c, TRUE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, gate, r, u, wr, ops, renamed,
                 nextO, specs, removedLive>>

ClRecheck(c) ==
  /\ alive /\ cl[c].pc = "recheck"
  /\ LET e == phys["old"] IN
       IF e = None THEN cl' = [cl EXCEPT ![c].pc = "mark"] /\ UNCHANGED <<lockH, rsv>>
       ELSE IF (PathBound \/ e.o = cl[c].chk) /\ Stamped(e, cl[c].st)
       THEN cl' = [cl EXCEPT ![c].pc = "remove"] /\ UNCHANGED <<lockH, rsv>>
       ELSE End(c, TRUE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, gate, r, u, wr, ops, renamed,
                 nextO, specs, removedLive>>

\* remove(): by path where PathBound, else the conditional removal of the memory and SQLite roots
ClRemove(c) ==
  /\ alive /\ cl[c].pc = "remove"
  /\ LET e == phys["old"] IN
       \/ /\ e # None
          /\ PathBound \/ (e.o = cl[c].chk /\ Stamped(e, cl[c].st))
          /\ phys' = [phys EXCEPT !["old"] = None]
          /\ removedLive' = (removedLive \/ e # cl[c].st)
          /\ cl' = [cl EXCEPT ![c].pc = "mark"] /\ UNCHANGED <<lockH, rsv>>
       \/ /\ e = None /\ cl' = [cl EXCEPT ![c].pc = "mark"]
          /\ UNCHANGED <<phys, removedLive, lockH, rsv>>
       \/ End(c, TRUE) /\ UNCHANGED <<phys, removedLive>>
  /\ UNCHANGED <<alive, booting, crashes, mark, newRow, rec, gate, r, u, wr, ops, renamed, nextO,
                 specs>>

ClMark(c) ==
  /\ alive /\ cl[c].pc = "mark"
  /\ \/ /\ IF mark.vac /\ mark.ino = cl[c].id
           THEN mark' = [vac |-> TRUE, ino |-> nextO, st |-> None] /\ nextO' = nextO + 1
           ELSE UNCHANGED <<mark, nextO>>
        /\ cl' = [cl EXCEPT ![c].pc = "retire"] /\ UNCHANGED <<lockH, rsv>>
     \/ End(c, TRUE) /\ UNCHANGED <<mark, nextO>>
  /\ UNCHANGED <<alive, booting, crashes, phys, newRow, rec, gate, r, u, wr, ops, renamed, specs,
                 removedLive>>

ClRetire(c) ==
  /\ alive /\ cl[c].pc = "retire"
  /\ \/ rec' = NoRec /\ End(c, FALSE)
     \/ rec' = rec /\ End(c, TRUE)
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, gate, r, u, wr, ops, renamed, nextO,
                 specs, removedLive>>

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

\* writeFile(n) or rm(n): privateOp -> gate.enter, reservedOp(), then the call
UStart(n, k) ==
  /\ alive /\ ~booting /\ u.pc = "idle" /\ ops < MaxOps
  /\ ~(gate /\ FixDrain)
  /\ ops' = ops + 1
  /\ IF n = "old" /\ rsv
     THEN /\ u' = [pc |-> "busy", n |-> n, k |-> k]
          /\ IF rec.ph = "clean" /\ ~Retrying /\ HasFree
             THEN Spawn(rec.id, "retry") /\ UNCHANGED r
             ELSE IF rec.ph # "none" /\ rec.retry /\ Idle
             THEN \/ Nudge /\ UNCHANGED <<cl, rsv>>
                  \/ UNCHANGED <<r, cl, rsv>>
             ELSE IF rec.ph = "none" \/ (rec.ph = "copy" /\ ~rec.retry)
             THEN rsv' = FALSE /\ UNCHANGED <<r, cl>>
             ELSE UNCHANGED <<r, cl, rsv>>
          /\ UNCHANGED <<phys, nextO, specs, mark, newRow>>
     ELSE /\ rsv' = IF rsv /\ (rec.ph = "none" \/ (rec.ph = "copy" /\ ~rec.retry)) THEN FALSE ELSE rsv
          /\ u' = [pc |-> "call", n |-> n, k |-> k]
          /\ UNCHANGED <<r, cl, phys, nextO, specs, mark, newRow>>
  /\ UNCHANGED <<alive, booting, crashes, rec, gate, lockH, wr, renamed, removedLive>>

\* the call goes on: EBUSY while the name is reserved, else its write lands, or fails
UEnd ==
  /\ alive /\ u.pc # "idle"
  /\ u' = [u EXCEPT !.pc = "idle"]
  /\ IF (u.n = "old" /\ rsv) THEN UNCHANGED <<phys, nextO, specs, mark, newRow>>
     ELSE \/ IF u.k = "write" THEN Write(u.n) ELSE Remove(u.n)
          \/ UNCHANGED <<phys, nextO, specs, mark, newRow>>
  /\ UNCHANGED <<alive, booting, crashes, rec, rsv, gate, r, cl, lockH, wr, ops, renamed,
                 removedLive>>

\* writeSession(old) before the rename, and its close
WOpen ==
  /\ alive /\ ~booting /\ wr.pc = "idle" /\ ~renamed /\ ~(gate /\ FixDrain)
  /\ phys["old"] # None
  /\ wr' = [pc |-> "open", o |-> phys["old"].o]
  /\ UNCHANGED <<alive, booting, crashes, phys, mark, newRow, rec, rsv, gate, r, cl, lockH, u, ops,
                 renamed, nextO, specs, removedLive>>

WClose ==
  /\ alive /\ wr.pc = "open"
  /\ wr' = [wr EXCEPT !.pc = "done"]
  /\ IF \E n \in Names : phys[n].o = wr.o
     THEN LET n == CHOOSE x \in Names : phys[x].o = wr.o IN
          \/ /\ phys' = [phys EXCEPT ![n].d = nextO] /\ nextO' = nextO + 1
             /\ specs' = {ByFile(s, nextO) : s \in specs}
          \/ UNCHANGED <<phys, nextO, specs>>
     ELSE UNCHANGED <<phys, nextO, specs>>
  /\ UNCHANGED <<alive, booting, crashes, mark, newRow, rec, rsv, gate, r, cl, lockH, u, ops,
                 renamed, removedLive>>

\* the tab or process stops: its memory and its calls go, the stores stay
Crash ==
  /\ alive /\ crashes < MaxCrashes
  /\ alive' = FALSE /\ crashes' = crashes + 1 /\ booting' = FALSE
  /\ rsv' = FALSE /\ gate' = FALSE /\ lockH' = 0
  /\ cl' = [c \in Slots |-> Free]
  /\ r' = [r EXCEPT !.pc = "done"]
  /\ u' = [u EXCEPT !.pc = "idle"]
  /\ wr' = [wr EXCEPT !.pc = "done"]
  /\ UNCHANGED <<phys, mark, newRow, rec, ops, renamed, nextO, specs, removedLive>>

\* the next boot: reconcile() -> finishRenames()
Boot ==
  /\ ~alive
  /\ alive' = TRUE
  /\ IF rec.ph = "none"
     THEN UNCHANGED <<booting, r, cl, rsv>>
     ELSE IF rec.retry
     THEN \/ rsv' = TRUE /\ UNCHANGED <<booting, r, cl>>
          \/ /\ booting' = TRUE /\ rsv' = TRUE
             /\ IF rec.ph = "clean"
                THEN /\ cl' = [cl EXCEPT ![1] = [Free EXCEPT !.pc = "lock", !.id = rec.id, !.by = "replay"]]
                     /\ r' = [r EXCEPT !.pc = "cleaning", !.mode = "replay", !.slot = 1]
                ELSE r' = [r EXCEPT !.pc = "rp", !.mode = "replay", !.snap = None, !.slot = 0] /\ cl' = cl
     ELSE /\ booting' = TRUE
          /\ IF rec.ph = "clean"
             THEN /\ cl' = [cl EXCEPT ![1] = [Free EXCEPT !.pc = "lock", !.id = rec.id, !.by = "replay"]]
                  /\ r' = [r EXCEPT !.pc = "cleaning", !.mode = "replay", !.slot = 1]
                  /\ rsv' = TRUE
             ELSE r' = [r EXCEPT !.pc = "rp", !.mode = "replay", !.snap = None, !.slot = 0]
                  /\ UNCHANGED <<cl, rsv>>
  /\ UNCHANGED <<crashes, phys, mark, newRow, rec, gate, lockH, u, wr, ops, renamed, nextO, specs,
                 removedLive>>

Next ==
  \/ RStart \/ RIntend \/ RReplay \/ RRead \/ RWrite \/ RUndo \/ RDrop \/ RCommit \/ RPremove
  \/ RRelease \/ RCleaned
  \/ \E c \in Slots : ClLock(c) \/ ClCheck(c) \/ ClProbe(c) \/ ClOwns(c) \/ ClRecheck(c)
                      \/ ClRemove(c) \/ ClMark(c) \/ ClRetire(c)
  \/ \E n \in Names, k \in {"write", "rm"} : UStart(n, k)
  \/ UEnd \/ WOpen \/ WClose \/ Crash \/ Boot

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ r.pc \in {"idle", "intend", "rp", "read", "write", "undo", "drop", "commit", "premove",
               "release", "cleaning", "legacy", "done"}
  /\ \A c \in Slots : cl[c].pc \in {"free", "lock", "check", "probe", "owns", "recheck", "remove",
                                    "mark", "retire"}
  /\ rec.ph \in {"none", "copy", "clean"}
  /\ u.pc \in {"idle", "busy", "call"}
  /\ lockH \in {0} \cup Slots
  /\ {r.lost, r.won, r.moved} \subseteq BOOLEAN

Settled ==
  /\ alive /\ ~booting /\ Idle /\ ~Busy /\ rec = NoRec /\ ~rsv
  /\ \A c \in Slots : cl[c].pc = "free"

Agree == Settled => [n \in Names |-> phys[n].d] \in {s.m : s \in specs}

NoLiveRemoval == ~removedLive

NoLegacy == r.pc # "legacy"

OwnLiveCommit == ~r.lost

NoFalseSuccess == r.won => r.moved
====
