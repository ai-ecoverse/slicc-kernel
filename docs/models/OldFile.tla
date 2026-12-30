---- MODULE OldFile ----
(* A program opens a file on a mount anew (O_TRUNC, or ftruncate to nothing), writes twice and closes
   it. The driver can make the cut a part of the save (cutsInSession, a picked folder), so that the
   file that was there stays until a save has succeeded (#3110). CloseSaves covers who waits for a save
   and gets its error.

   The disk has the old file, or what a save stored: a sequence of cells, "old" bytes among them if a
   write landed in the old file. The driver's session starts from what is on the disk and replaces it
   whole when it is released.

   Cut      the open: the session begins and is cut to nothing (MountTable.cut). FixLater: only if the
            file is open for writing, which the program's hold says by then; without it the disk is
            emptied at once, as before #3110.
   Write    a write lands in the session, or begins a new one after a save (MountTable.session).
            FixAgain: if the save of a cut file has failed, the new session is cut first (emptied);
            without it the bytes land in the old file.
   Save     fsync, the last close, or another program that reads what was written. It succeeds or
            fails. A program that only looks at the size, or reads a file that is still empty, begins
            none: the kernel knows both (unstored). FixLook: without it, it does.
   Close    ends it: what isn't stored is forgotten, and the file on the disk is what all see again.

   Kept: as long as no save of the program itself has succeeded, the old file is on the disk. NoMix: it never has old bytes
   and new ones. Empty: while the file is open and nothing was stored, other programs see no old bytes.

   Left out: a reader's save in the middle, that succeeds: the old file is gone then, and has been
   replaced by what was written so far, as with fsync. A rename, which saves first.

   Code (compared with this model; `npm run models -- --stamp OldFile` after comparing again):
     src/mount/mount-fs.ts MountTable.session 00a4c417
     src/mount/mount-fs.ts MountTable.commit 0a0396e1
     src/mount/mount-fs.ts MountTable.cut cc762c39
     src/mount/mount-fs.ts MountTable.cuts ed99eefb
     src/mount/mount-fs.ts MountTable.unstored e3610a2b
     src/mount/mount-fs.ts MountTable.saved 9e76b70f
     src/launcher.ts Launcher.released 4465031d
     src/launcher.ts Launcher.writing 78762def
     src/realm/live-vfs-fs.ts emptiedToOpen 24fcf676
     src/realm/live-vfs-fs.ts cutAtOpen 9ef5f351
*)
EXTENDS Naturals

CONSTANTS FixLater, FixAgain, FixLook

VARIABLES disk, session, emptied, pc, writes, stored, saw
vars == <<disk, session, emptied, pc, writes, stored, saw>>

None == {"none"}
Init == /\ disk = {"old"} /\ session = None /\ emptied = FALSE
        /\ pc = "open" /\ writes = 0 /\ stored = FALSE /\ saw = {}

Cut == /\ pc = "open" /\ pc' = "run"
       /\ IF FixLater THEN session' = {} /\ UNCHANGED disk
          ELSE session' = None /\ disk' = {}
       /\ UNCHANGED <<emptied, writes, stored, saw>>
Write == /\ pc = "run" /\ writes < 2 /\ writes' = writes + 1
         /\ LET from == IF session # None THEN session ELSE IF emptied THEN {} ELSE disk
            IN session' = from \cup {"new"}
         /\ emptied' = FALSE
         /\ UNCHANGED <<disk, pc, stored, saw>>
Save(ending, own) == IF session = None THEN UNCHANGED <<disk, session, stored>> /\ emptied' = (emptied /\ ~ending)
        ELSE /\ session' = None
             /\ \/ disk' = session /\ stored' = (stored \/ own) /\ emptied' = FALSE
                \/ UNCHANGED <<disk, stored>> /\ emptied' = (FixAgain /\ ~stored /\ ~ending)
Sync == pc = "run" /\ Save(FALSE, TRUE) /\ UNCHANGED <<pc, writes, saw>>
Close == pc = "run" /\ pc' = "done" /\ Save(TRUE, TRUE) /\ UNCHANGED <<writes, saw>>
Known == IF session # None THEN session ELSE IF emptied THEN {} ELSE disk
Look == /\ pc = "run" /\ saw' = saw \cup Known
        /\ IF FixLook THEN UNCHANGED <<disk, session, emptied, stored>> ELSE Save(FALSE, FALSE)
        /\ UNCHANGED <<pc, writes>>

Next == Cut \/ Write \/ Sync \/ Close \/ Look
Spec == Init /\ [][Next]_vars

Kept == ~stored => disk = {"old"}
NoMix == ~({"old", "new"} \subseteq disk)
Empty == "old" \notin saw
NeverRetried == ~(writes = 2 /\ stored /\ disk = {"new"} /\ pc = "done")
====
