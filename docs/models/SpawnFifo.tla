---- MODULE SpawnFifo ----
(* A held-directory spawn open of a named FIFO: bind the endpoint, unlock, then wait.
   One relative blocking read-open already in dispatch, a nonblocking writer in its kernel, and
   one peer tab on the root. The peer renames f to moved and may create a different FIFO at f. The writer
   can require that rename first, then try either name. The tabs do not share pipe ends.

   Enter: Launcher.heldFor registers DIRECTORY_NAMESPACE with PathMarks.claimed before
   requesting the exclusive Web Lock under MountTable.atDirectory. No same-tab naming
   operation competes in this model, so registration and the snapshot of older naming
   operations are internal steps before the grant. Check: spawnOpen validates the held
   directory and openChecked checks the path and access. checked is an id, not a live handle.
   Bind: bindFifoAt stats the target; FifoTable.bind registers a reader in the table
   keyed by dev:ino and snapshots writeOpens before returning the waiting function. No
   await separates entry creation, incrementing the reader count and notifying waiters.
   LeaveAdmission: the callback returns the bound wait function. The Web Lock is released,
   then mount protection and the local PathMarks registration end. Only the Web Lock is
   visible to this model's peer; openVfs cannot invoke the function until all three end.
   Wait/Meet/Install: openVfs calls the returned function, waits if necessary and installs
   the returned OpenFile. written records even a writer that opened and closed in the gap.
   RequestMove/GrantMove/Move/ReleaseMove/Replace: a shared namespace request, grant,
   native rename, lock release, then a separate create at the vacant name.
   Write(id)/CloseWriter: FifoTable.bind with O_WRONLY|O_NONBLOCK; ENXIO with no reader on
   that inode, otherwise it increments writeOpens; releasing the writer cannot undo it.
   Cancel/AbortOpen/CloseFd: parent die or lane close interrupts the private child. A pending
   changed() abort listener rejects immediately; its catch then releases the reader count.
   If a writer notified the reader first, the wait has already resolved and frame.close
   instead closes the fd. ReaderTabGone drops its in-memory table and lock; PeerTabGone
   drops the peer request/grant, preserving any already-completed rename or replacement.

   SameEndpoint checks that the reader belongs to the FIFO checked under admission. PeerProgress
   does not assume a writer or a kill. Teardown drops a cancelled end even if no writer arrives;
   a matched writer need not stay open for MatchedProgress. Weak fairness only for runnable
   kernel/admission and peer move steps: no deadline, external writer or cancellation assumed.
   FixBind off releases protection after Check but before target stat/registration. FixUnlock
   off awaits the writer while still holding the lock. FixCancel off omits interrupting the
   blocked child before awaiting its pending setup call. Each Broken config disables one fix.
   Bounds: one reader, up to one successful native move, one replacement and one writer attempt.
   Admission and storage calls finish once granted; no I/O failure, unrelated local replacement
   gates (#2440), directory-copy protocol or lock queue of three operations (#2429) is modelled.

   Code:
   src/kernel/fifo.ts FifoTable.notify 77b1e4c6
   src/kernel/process.ts WasmProcess.cancelSignal 97ab4d60
   src/kernel/process.ts WasmProcess.blockingSignal 04648781
   src/fs/unlinked.ts PathMarks.claimed aa710262
   src/mount/mount-fs.ts MountTable.atDirectory cd54c2b0
   src/fs/opfs.ts OpfsFs.withoutDirectoryChanges f3ea016b
   src/kernel/process.ts WasmProcess.spawnOpen bb11467b
   src/kernel/process.ts WasmProcess.openNamed c849329e
   src/kernel/process.ts WasmProcess.openChecked 87108c11
   src/kernel/process.ts WasmProcess.openPlain d3c6fb38
   src/kernel/process.ts WasmProcess.openClaimed 1a4f5e0d
   src/kernel/process.ts WasmProcess.openAt 8204340e
   src/kernel/process.ts WasmProcess.bindNamedFifo 14e866fc
   src/kernel/process.ts WasmProcess.bindFifoAt 253b1856
   src/kernel/process.ts WasmProcess.bindFifo 3b64b7c2
   src/kernel/process.ts WasmProcess.openVfs f040ed38
   src/kernel/process.ts WasmProcess.spawnFrame d8abde57
   src/kernel/process.ts WasmProcess.die 9e26e954
   src/kernel/spawn-setup.ts SpawnLane.step bdbe6869
   src/kernel/spawn-setup.ts SpawnLane.close 2e964af3
   src/kernel/fifo.ts FifoTable.bind 0ea009f5
   src/kernel/fifo.ts FifoTable.entry 8c3cb79c
   src/kernel/fifo.ts FifoTable.count e528f044
   src/kernel/fifo.ts FifoTable.changed aa3bf742
   src/kernel/fifo.ts FifoTable.release 2a60ac4d
   src/kernel/fifo.ts FifoTable.drop fc0de8f0
   src/kernel/fifo.ts FifoTable.end bef9908a
   src/launcher.ts Launcher.heldFor 3eba2205
   src/fs/opfs.ts OpfsFs.directoryChange dd0d524b
   src/fs/opfs.ts OpfsFs.directoryNamespace f772e7f7
*)
CONSTANTS FixBind, FixUnlock, FixCancel
VARIABLES reader, peer, lock, name, checked, bound, writer, written, closing
vars == <<reader, peer, lock, name, checked, bound, writer, written, closing>>
Ids == {"old", "new"}
MaybeId == Ids \cup {"none"}
Unlock(who) == IF lock = who THEN "free" ELSE lock

Init == /\ reader = "start" /\ peer = "idle" /\ lock = "free" /\ name = "old"
        /\ checked = "none" /\ bound = "none" /\ writer = "idle" /\ written = "none"
        /\ closing = FALSE

Enter == /\ reader = "start" /\ lock = "free"
         /\ reader' = "check" /\ lock' = "reader"
         /\ UNCHANGED <<peer, name, checked, bound, writer, written, closing>>

Check == /\ reader = "check"
         /\ checked' = name /\ reader' = IF name = "none" THEN "done" ELSE "bind"
         /\ lock' = IF name = "none" \/ ~FixBind THEN "free" ELSE lock
         /\ UNCHANGED <<peer, name, bound, writer, written, closing>>

Bind == /\ reader = "bind"
        /\ bound' = name /\ reader' = IF name = "none" THEN "done" ELSE "bound"
        /\ lock' = IF name = "none" THEN Unlock("reader") ELSE lock
        /\ UNCHANGED <<peer, name, checked, writer, written, closing>>

LeaveAdmission == /\ reader = "bound" /\ reader' = "admitted"
                  /\ lock' = IF FixUnlock THEN Unlock("reader") ELSE lock
                  /\ UNCHANGED <<peer, name, checked, bound, writer, written, closing>>

Wait == /\ reader = "admitted" /\ written # bound /\ ~(closing /\ FixCancel)
        /\ reader' = "waiting"
        /\ UNCHANGED <<peer, lock, name, checked, bound, writer, written, closing>>

Meet == /\ reader \in {"admitted", "waiting"} /\ written = bound
        /\ reader' = "met"
        /\ UNCHANGED <<peer, lock, name, checked, bound, writer, written, closing>>

Install == /\ reader = "met" /\ reader' = "installed" /\ lock' = Unlock("reader")
           /\ UNCHANGED <<peer, name, checked, bound, writer, written, closing>>

Cancel == /\ ~closing /\ closing' = TRUE
          /\ reader' = IF FixCancel /\ reader = "waiting" /\ written # bound
                       THEN "interrupted" ELSE reader
          /\ UNCHANGED <<peer, lock, name, checked, bound, writer, written>>

AbortOpen == /\ (reader = "interrupted" \/ (reader = "admitted" /\ written # bound))
             /\ closing /\ FixCancel
             /\ reader' = "done" /\ bound' = "none" /\ lock' = Unlock("reader")
             /\ UNCHANGED <<peer, name, checked, writer, written, closing>>

CloseFd == /\ reader = "installed" /\ reader' = "done" /\ bound' = "none"
           /\ UNCHANGED <<peer, lock, name, checked, writer, written, closing>>

RequestMove == /\ peer = "idle" /\ peer' = "queued"
               /\ UNCHANGED <<reader, lock, name, checked, bound, writer, written, closing>>
GrantMove == /\ peer = "queued" /\ lock = "free" /\ peer' = "moving" /\ lock' = "peer"
             /\ UNCHANGED <<reader, name, checked, bound, writer, written, closing>>
Move == /\ peer = "moving" /\ peer' = "renamed" /\ name' = "none"
        /\ UNCHANGED <<reader, lock, checked, bound, writer, written, closing>>
ReleaseMove == /\ peer = "renamed" /\ peer' = "moved" /\ lock' = "free"
               /\ UNCHANGED <<reader, name, checked, bound, writer, written, closing>>
Replace == /\ peer = "moved" /\ peer' = "replaced" /\ name' = "new"
           /\ UNCHANGED <<reader, lock, checked, bound, writer, written, closing>>

AtNames == (IF name = "none" THEN {} ELSE {name}) \cup
           (IF name # "old" THEN {"old"} ELSE {})
Write(id) == /\ writer = "idle" /\ id \in AtNames
             /\ writer' = IF id = bound THEN "open" ELSE "refused"
             /\ written' = IF id = bound THEN id ELSE "none"
             /\ UNCHANGED <<reader, peer, lock, name, checked, bound, closing>>
CloseWriter == /\ writer = "open" /\ writer' = "closed"
               /\ UNCHANGED <<reader, peer, lock, name, checked, bound, written, closing>>

ReaderTabGone == /\ reader # "done" /\ reader' = "done" /\ bound' = "none"
                 /\ lock' = Unlock("reader") /\ writer' = "closed"
                 /\ UNCHANGED <<peer, name, checked, written, closing>>
PeerTabGone == /\ peer # "gone" /\ peer' = "gone" /\ lock' = Unlock("peer")
               /\ UNCHANGED <<reader, name, checked, bound, writer, written, closing>>

ReaderStep == Enter \/ Check \/ Bind \/ LeaveAdmission \/ Wait \/ Meet \/ Install \/ AbortOpen
              \/ (closing /\ CloseFd)
PeerStep == GrantMove \/ Move \/ ReleaseMove
Next == ReaderStep \/ PeerStep \/ Cancel \/ CloseFd \/ RequestMove \/ Replace \/ CloseWriter
        \/ (\E id \in Ids : Write(id)) \/ ReaderTabGone \/ PeerTabGone
Spec == Init /\ [][Next]_vars /\ WF_vars(ReaderStep) /\ WF_vars(PeerStep)

TypeOK == /\ reader \in {"start","check","bind","bound","admitted","waiting","interrupted","met","installed","done"}
          /\ peer \in {"idle","queued","moving","renamed","moved","replaced","gone"}
          /\ lock \in {"free","reader","peer"} /\ name \in MaybeId /\ checked \in MaybeId
          /\ bound \in MaybeId /\ writer \in {"idle","refused","open","closed"}
          /\ written \in MaybeId /\ closing \in BOOLEAN
SameEndpoint == bound # "none" => bound = checked
NoLeakedReader == reader = "done" => bound = "none"
PeerProgress == (peer = "queued") ~> (peer \in {"moved","replaced","gone"})
Teardown == closing ~> (reader = "done" /\ bound = "none")
MatchedProgress == (written # "none") ~> (reader \in {"installed","done"})
====
