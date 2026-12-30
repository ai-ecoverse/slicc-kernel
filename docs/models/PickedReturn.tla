---- MODULE PickedReturn ----
(* A picked folder that didn't answer for 30 seconds, and comes back by itself (#3144). The kernel gave
   up on every call that was under way: each has failed with EIO. The browser may still finish them.

   Here one call was given up on, the save of file f with the text "old". Another program has file g
   open. It wrote part 1 before, and writes 2 and 3 and closes at any time.

   Deliver  the save was still on its way to the driver, and arrives there.
   Finish   the browser finishes the save: f is "old". It may never do so.
   Stop     the driver takes no more calls of the old connection (ServedFilesystem.ended, FixStop).
   Return   the folder has a new connection (MountTable.comeBack). FixWait: only when no old call runs.
            FixGone: not if the folder was unmounted meanwhile. The driver drops what it has of a file
            that missed a write (Medium.keepOnly, in ReturningDriver.back).
   Umount   somebody unmounts the folder while it is failed. What g had is lost.
   Again    the folder is mounted again by hand (#3157). FixAgain: its calls wait until no old call runs
            (Launcher.earlier). The driver of a folder that is unmounted takes no more calls either.
   Save     a program saves f with the text "new", and is told that it is saved.
   Write    the next part of g. If the folder is failed, the program gets EIO and the file has missed
            something (WriteSession.lost, FixTold); from then on each write gets EIO. That is so too if
            it was refused before it reached the mount, by a question about the size (VfsNodes.refused).
   Close    if g has missed something, the close says EIO and saves nothing. Otherwise it saves g, or
            says EIO because the folder is failed.

   Newest: once "new" is saved, f is "new". Whole: a close without an error has saved all of g. Gone: an
   unmounted folder has no connection. Back: when the browser is done with the save, the folder comes
   back or is unmounted. If it never is, nothing here lets the folder come back.

   Left out: a folder that the browser can't tell is the same, because it was reached by another path.
   Two mounts of one folder that both work, which never waited for each other. The permission, which only decides whether the drive is empty when it comes back. A call of
   the new connection that isn't answered: that is the same again.

   Code (compared with this model; `npm run models -- --stamp PickedReturn` after comparing again):
     src/mount/driver.ts serveFilesystem 1a74dc87
     src/mount/mount-fs.ts MountTable.crashed c8b89c1e
     src/mount/mount-fs.ts MountTable.comeBack d041ed9f
     src/mount/mount-fs.ts MountTable.session d5139ee2
     src/mount/mount-fs.ts MountTable.commit c0624c44
     src/mount/mount-fs.ts MountTable.during 1157f8b1
     src/mount/mount-fs.ts MountTable.missed 4a1b3adf
     src/kernel/vfs-file.ts description 1d9c3ff5
     src/mount/mount-fs.ts MountTable.refused 3ad18a59
     src/mount/mount-fs.ts MountTable.changing b6b6f361
     src/launcher.ts Launcher.putIn a357797a
     src/launcher.ts Launcher.earlier abc7b1f8
     src/launcher.ts Launcher.fsaDriver ed7eac34
*)
EXTENDS Naturals

CONSTANTS FixStop, FixWait, FixGone, FixTold, FixAgain

VARIABLES old, stopped, conn, mounted, f, saved, part, kept, lost, closed, g
vars == <<old, stopped, conn, mounted, f, saved, part, kept, lost, closed, g>>

Init ==
  /\ old \in {"queued", "running"} /\ stopped = FALSE
  /\ conn = "failed" /\ mounted = TRUE
  /\ f = "first" /\ saved = FALSE
  /\ part = 2 /\ kept = {1} /\ lost = FALSE /\ closed = "no" /\ g = {}

OfF == <<f, saved>>
OfG == <<part, kept, lost, closed, g>>

Deliver == /\ old = "queued" /\ ~stopped /\ old' = "running"
           /\ UNCHANGED <<stopped, conn, mounted, OfF, OfG>>
Finish == /\ old = "running" /\ old' = "over" /\ f' = "old"
          /\ UNCHANGED <<stopped, conn, mounted, saved, OfG>>
Stop == /\ FixStop /\ conn = "failed" /\ ~stopped /\ stopped' = TRUE
        /\ UNCHANGED <<old, conn, mounted, OfF, OfG>>
Return == /\ conn = "failed" \/ (~FixGone /\ conn = "none")
          /\ conn' = "ok"
          /\ (FixStop => stopped)
          /\ (FixWait => old # "running")
          /\ (FixGone => mounted)
          /\ kept' = (IF lost THEN {} ELSE kept)
          /\ UNCHANGED <<old, stopped, mounted, OfF, part, lost, closed, g>>
Umount == /\ mounted /\ conn = "failed" /\ mounted' = FALSE /\ conn' = "none"
          /\ stopped' = (stopped \/ FixStop)
          /\ kept' = {} /\ lost' = (lost \/ FixTold)
          /\ UNCHANGED <<old, OfF, part, closed, g>>
Again == /\ ~mounted /\ mounted' = TRUE /\ conn' = "ok"
         /\ (FixAgain => old # "running")
         /\ UNCHANGED <<old, stopped, OfF, OfG>>
Save == /\ conn = "ok" /\ ~saved /\ f' = "new" /\ saved' = TRUE
        /\ UNCHANGED <<old, stopped, conn, mounted, OfG>>
Write == /\ closed = "no" /\ part <= 3 /\ part' = part + 1
         /\ IF conn = "ok" /\ ~lost THEN kept' = kept \cup {part} /\ UNCHANGED lost
            ELSE lost' = (lost \/ FixTold) /\ UNCHANGED kept
         /\ UNCHANGED <<old, stopped, conn, mounted, OfF, closed, g>>
Close == /\ closed = "no" /\ part = 4
         /\ IF conn = "ok" /\ ~lost THEN closed' = "ok" /\ g' = kept
            ELSE closed' = "EIO" /\ UNCHANGED g
         /\ UNCHANGED <<old, stopped, conn, mounted, OfF, part, kept, lost>>

Next == Deliver \/ Finish \/ Stop \/ Return \/ Umount \/ Again \/ Save \/ Write \/ Close
Spec == Init /\ [][Next]_vars /\ WF_vars(Stop) /\ WF_vars(Return)

Newest == saved => f = "new"
Whole == closed = "ok" => g = {1, 2, 3}
Gone == ~mounted => conn # "ok"
Back == (old = "over") ~> (conn = "ok" \/ ~mounted)
====
