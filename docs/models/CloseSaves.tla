---- MODULE CloseSaves ----
(* A file on a mount that writes through one session for each open file: a picked folder, or a package
   driver that declares sessions (#3102). The driver keeps what is written and stores it when the
   session's handle is released. Whoever closes the file last, and fsync, wait for that and get its
   error.

   Two programs have the file open for writing, A and B. Each writes once, may call fsync, and closes;
   or it is killed (Kill), and the kernel closes for it. A reader opens the file at any time.

   Begin    a write takes the session of the file, or begins one (MountTable.session). Its handle is
            opened once the save before it is over.
   Land     the driver has taken the bytes.
   Start    a save begins (MountTable.commit): the session is over, and a write from now on begins a
            new one. The last closer does it, fsync, and a reader, which wants to see what was written.
   Release  the driver stores the session, or fails (disk full, mount gone). FixInFlight: only once the
            writes that use its handle have landed. Without it such a write finds the handle closed.
   Take     closer and fsync wait for the save (MountTable.saved) and take its error. FixKeep: the
            error of a save that a reader began is kept for them; without it only the reader hears it.
            FixWait: without it the close doesn't wait and drops the error, as before #3102.
   Close    if another program has the file open for writing, a close doesn't save and is done.
   Log      nobody is there to take the error of a killed program's save: it goes to the kernel's log.

   Stored: once all are done, what was written is on the disk, or an error was given to a writer or
   to the log. Early: the last to close is done only once the save is over. Handles: no write finds
   its handle closed.

   Two writers whose bytes are lost in one save: the first that closes or syncs gets the error, the
   other doesn't. On Linux both would, by fsync.

   Left out: a second save that begins while one runs, which waits for it; here it begins after it.
   A rename, which saves first and waits, as before. What the mount had stored before. Mounts without
   sessions, where each write waits for its own release.

   Code (compared with this model; `npm run models -- --stamp CloseSaves` after comparing again):
     src/mount/mount-fs.ts MountTable.session d5139ee2
     src/mount/mount-fs.ts MountTable.commit c0624c44
     src/mount/mount-fs.ts MountTable.saved b6a12491
     src/mount/mount-fs.ts MountTable.during 1157f8b1
     src/mount/mount-fs.ts HeldPaths.holdOpen ad3c9ae6
     src/mount/mount-fs.ts HeldSet.ended fdafde20
     src/mount/mount-fs.ts HeldSet.execed 54fb6b91
     src/kernel/vfs-file.ts VfsNodes.closed 69960ad8
     src/launcher.ts Launcher.released 98d169d1
     src/launcher.ts Launcher.saved a89983b0
     src/launcher.ts Launcher.synced bf5de0d8
*)
EXTENDS Naturals

CONSTANTS FixInFlight, FixKeep, FixWait

Writers == {"A", "B"}

VARIABLES pc, killed, open, bytes, using, saving, sbytes, susing, kept, disk, lost, told, bad, reads
vars == <<pc, killed, open, bytes, using, saving, sbytes, susing, kept, disk, lost, told, bad, reads>>

Init ==
  /\ pc = [w \in Writers |-> "write"] /\ killed = {}
  /\ open = FALSE /\ bytes = {} /\ using = {}
  /\ saving = FALSE /\ sbytes = {} /\ susing = {} /\ kept = FALSE
  /\ disk = {} /\ lost = {} /\ told = FALSE /\ bad = FALSE /\ reads = 0

Session == <<open, bytes, using>>
Saving == <<saving, sbytes, susing>>
Others == <<disk, lost, told, bad, reads>>

Begin(w) == /\ pc[w] = "write" /\ pc' = [pc EXCEPT ![w] = "landing"]
            /\ open' = TRUE /\ using' = using \cup {w}
            /\ UNCHANGED <<killed, bytes, Saving, kept, Others>>
Land(w) == /\ pc[w] = "landing" /\ (w \in using => ~saving)
           /\ pc' = [pc EXCEPT ![w] = "written"]
           /\ bytes' = (IF w \in using THEN bytes \cup {w} ELSE bytes)
           /\ sbytes' = (IF w \in susing THEN sbytes \cup {w} ELSE sbytes)
           /\ using' = using \ {w} /\ susing' = susing \ {w}
           /\ bad' = (bad \/ w \notin using \cup susing)
           /\ UNCHANGED <<killed, open, saving, kept, disk, lost, told, reads>>
Kill(w) == /\ pc[w] = "written" /\ pc' = [pc EXCEPT ![w] = "close"] /\ killed' = killed \cup {w}
           /\ UNCHANGED <<Session, Saving, kept, Others>>

Start == /\ saving' = TRUE /\ sbytes' = bytes /\ susing' = using
         /\ open' = FALSE /\ bytes' = {} /\ using' = {}
Same == UNCHANGED <<Session, Saving>>

Sync(w) == /\ pc[w] = "written" /\ ~saving /\ pc' = [pc EXCEPT ![w] = "syncing"]
           /\ IF open THEN Start ELSE Same
           /\ UNCHANGED <<killed, kept, Others>>
ToClose(w) == /\ pc[w] = "written" /\ pc' = [pc EXCEPT ![w] = "close"]
              /\ UNCHANGED <<killed, Session, Saving, kept, Others>>
Last(w) == \A v \in Writers \ {w} : pc[v] \in {"closing", "done"}
Close(w) == /\ pc[w] = "close"
            /\ IF ~Last(w) THEN pc' = [pc EXCEPT ![w] = "done"] /\ Same
               ELSE /\ ~saving /\ (IF open THEN Start ELSE Same)
                    /\ pc' = [pc EXCEPT ![w] = (IF FixWait THEN "closing" ELSE "done")]
            /\ UNCHANGED <<killed, kept, Others>>
Take(w) == /\ pc[w] \in {"syncing", "closing"} /\ ~saving
           /\ pc' = [pc EXCEPT ![w] = (IF pc[w] = "syncing" THEN "close" ELSE "done")]
           /\ told' = (told \/ kept) /\ kept' = FALSE
           /\ UNCHANGED <<killed, Session, Saving, disk, lost, bad, reads>>

Read == /\ reads < 2 /\ ~saving /\ open /\ Start /\ reads' = reads + 1
        /\ UNCHANGED <<pc, killed, kept, disk, lost, told, bad>>

Waiting == \E w \in Writers : pc[w] \in {"syncing", "closing"}
Release == /\ saving /\ (FixInFlight => susing = {})
           /\ saving' = FALSE /\ sbytes' = {} /\ susing' = {}
           /\ \/ disk' = disk \cup sbytes /\ UNCHANGED <<lost, kept>>
              \/ lost' = lost \cup sbytes /\ kept' = (kept \/ FixKeep \/ Waiting) /\ UNCHANGED disk
           /\ UNCHANGED <<pc, killed, Session, told, bad, reads>>

Next == \/ \E w \in Writers : Begin(w) \/ Land(w) \/ Kill(w) \/ Sync(w) \/ ToClose(w) \/ Close(w) \/ Take(w)
        \/ Read \/ Release
Spec == Init /\ [][Next]_vars

Done == \A w \in Writers : pc[w] = "done"
Stored == Done => told \/ (lost = {} /\ disk = Writers)
Early == Done => ~open /\ ~saving
Handles == ~bad
NeverLost == ~(Done /\ lost # {})
NeverSplit == ~(Done /\ lost # {} /\ disk # {})
====
