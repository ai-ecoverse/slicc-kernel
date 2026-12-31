---- MODULE OpenCreate ----
(* An open that may create its file (O_CREAT without O_EXCL), while another tab makes or removes
   that file (#2815). WasmProcess.openNamed: JS programs' ctx.open and posix_spawn's file actions.
   The shell and other programs that ask for the create by itself use the same exclusive create.

   The file at the name, if any, was made by this open or by the other tab. It has bytes only the
   other tab writes, and an owner and mode set by whoever made it.

   PeerMake     the other tab makes the file with its bytes, its owner and mode. A kernel makes it
                under the create lock; a whole-file write takes it too (OpfsFs.makingAmongPeers).
   PeerRemove   the other tab removes it.
   Look         the open looks whether the file is there (protectOpen, refuseReadonly) and then
                checks what it may do: create in the directory, or open this file (mayOpen). With
                users: 'enforce' openTarget does both, and acting (CheckedTarget) runs the open.
   Again        with the name's turn in this kernel (onEntry), it looks again (openOrCreate). With
                FixRecheck, another answer than before starts the open again from Look.
   Make         nothing was there: it creates the file (VfsNodes.createNew). FixAtomic: only if
                there still is none, with its owner and mode, in one step. If another tab was first,
                FixRecheck starts again from Look; without it, the open goes on with that file.
                Without FixAtomic it writes an empty file at the name, whatever is there (Write),
                and then sets the owner and mode of whatever is there (Label), as before #2815.
   Open         it opens the file at the name. With FixGone, a file that is gone by now starts the
                open again; without it, the open answers ENOENT.
   Truncate     with Trunc (O_TRUNC), it then empties the file it opened.
   GiveUp       after Tries starts it answers EAGAIN, or ENOENT where acting counts the starts.

   Kept: the open never empties a file the other tab made, unless it was asked to truncate it.
   Labels: it never sets the owner or mode of a file the other tab made.
   Checked: an open that found the other tab's file where it meant to create one was checked again,
   against a file that was there.
   NoGone: the open doesn't answer ENOENT.

   Bounds: Makes files made by the other tab, Tries starts of the open, one name. Left out: two
   opens in one kernel, which take turns (onEntry); the other tab removing the file that was
   checked, or the one this open just made, and making another before the open, which any open by
   name may meet (whether the user may have that file is CheckedFile's); a record that the store refuses
   in Make, after which the file goes again under the same lock (NewRecord); and writers that take no part in the lock. The create is one step because the
   root has an exclusive create, or, on OPFS, which has none, because it takes a lock that
   exclusive creates and whole-file writes of the other kernels take too.

   Code (compared with this model; `npm run models -- --stamp OpenCreate` after comparing again):
     src/kernel/process.ts WasmProcess.openNamed c849329e
     src/kernel/process.ts WasmProcess.openChecked 2ae17a2d
     src/kernel/process.ts WasmProcess.openPlain 92d94bc2
     src/kernel/process.ts WasmProcess.openClaimed 1a4f5e0d
     src/kernel/process.ts WasmProcess.openTarget 1213a778
     src/kernel/process.ts WasmProcess.openAt 0c0589eb
     src/kernel/process.ts WasmProcess.protectOpen 4e7f09f3
     src/kernel/vfs-file.ts refuseReadonly d603aedd
     src/kernel/process.ts WasmProcess.openOrCreate 25fc1772
     src/kernel/vfs-file.ts VfsNodes.createNew 0dc279c3
     src/kernel/vfs-file.ts VfsNodes.claimed 47af201e
     src/fs/opfs.ts OpfsFs.createExclusive 0a54ae41
     src/fs/opfs.ts OpfsFs.createInParent 965ae89d
     src/fs/opfs.ts OpfsFs.creating 2d76becd
     src/fs/opfs.ts OpfsFs.writeFile e96f25b5
     src/fs/opfs.ts OpfsFs.makingAmongPeers d9cd54ee
     src/fs/opfs.ts OpfsFs.locked 7a0d5309
*)
EXTENDS Naturals

CONSTANTS Makes, Tries, Trunc, FixAtomic, FixRecheck, FixGone

Nothing == [by |-> "none", bytes |-> FALSE, label |-> "none"]
Peers == [by |-> "peer", bytes |-> TRUE, label |-> "peer"]
Mine == [by |-> "open", bytes |-> FALSE, label |-> "open"]

VARIABLES file, makes, pc, saw, made, starts, ended, emptied, relabelled

vars == <<file, makes, pc, saw, made, starts, ended, emptied, relabelled>>

There == file.by # "none"

Init ==
  /\ file \in {Nothing, Peers} /\ makes = 0
  /\ pc = "look" /\ saw = FALSE /\ made = FALSE /\ starts = 1 /\ ended = "no"
  /\ emptied = FALSE /\ relabelled = FALSE

PeerMake ==
  /\ makes < Makes /\ ~There
  /\ file' = Peers /\ makes' = makes + 1
  /\ UNCHANGED <<pc, saw, made, starts, ended, emptied, relabelled>>

PeerRemove ==
  /\ There
  /\ file' = Nothing
  /\ UNCHANGED <<makes, pc, saw, made, starts, ended, emptied, relabelled>>

Restart ==
  /\ made' = FALSE
  /\ UNCHANGED <<file, makes, saw, emptied, relabelled>>
  /\ IF starts < Tries
     THEN pc' = "look" /\ starts' = starts + 1 /\ UNCHANGED ended
     ELSE pc' = "end" /\ ended' = "EAGAIN" /\ UNCHANGED starts

Go(next) ==
  /\ pc' = next
  /\ UNCHANGED <<file, makes, saw, made, starts, ended, emptied, relabelled>>

Look ==
  /\ pc = "look"
  /\ saw' = There /\ pc' = "again"
  /\ UNCHANGED <<file, makes, made, starts, ended, emptied, relabelled>>

Again ==
  /\ pc = "again"
  /\ IF There # saw /\ FixRecheck THEN Restart
     ELSE Go(IF There THEN "open" ELSE IF FixAtomic THEN "make" ELSE "write")

Make ==
  /\ pc = "make"
  /\ IF ~There
     THEN /\ file' = Mine /\ made' = TRUE /\ pc' = "open"
          /\ UNCHANGED <<makes, saw, starts, ended, emptied, relabelled>>
     ELSE IF FixRecheck THEN Restart ELSE Go("open")

Write ==
  /\ pc = "write"
  /\ file' = IF There THEN [file EXCEPT !.bytes = FALSE] ELSE Mine
  /\ emptied' = (emptied \/ (file.by = "peer" /\ file.bytes))
  /\ made' = ~There
  /\ pc' = "label"
  /\ UNCHANGED <<makes, saw, starts, ended, relabelled>>

Label ==
  /\ pc = "label"
  /\ file' = IF There THEN [file EXCEPT !.label = "open"] ELSE file
  /\ relabelled' = (relabelled \/ file.by = "peer")
  /\ pc' = "open"
  /\ UNCHANGED <<makes, saw, made, starts, ended, emptied>>

Open ==
  /\ pc = "open"
  /\ IF There
     THEN /\ ended' = file.by
          /\ pc' = IF Trunc THEN "truncate" ELSE "end"
          /\ UNCHANGED <<file, makes, saw, made, starts, emptied, relabelled>>
     ELSE IF FixGone THEN Restart
     ELSE /\ ended' = "ENOENT" /\ pc' = "end"
          /\ UNCHANGED <<file, makes, saw, made, starts, emptied, relabelled>>

Truncate ==
  /\ pc = "truncate"
  /\ file' = IF file.by = ended THEN [file EXCEPT !.bytes = FALSE] ELSE file
  /\ pc' = "end"
  /\ UNCHANGED <<makes, saw, made, starts, ended, emptied, relabelled>>

Over == pc = "end" /\ UNCHANGED vars

Next ==
  \/ PeerMake \/ PeerRemove
  \/ Look \/ Again \/ Make \/ Write \/ Label \/ Open \/ Truncate \/ Over

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ file.by \in {"none", "peer", "open"} /\ file.label \in {"none", "peer", "open"}
  /\ file.bytes \in BOOLEAN /\ makes \in 0..Makes /\ starts \in 1..Tries
  /\ pc \in {"look", "again", "make", "write", "label", "open", "truncate", "end"}
  /\ ended \in {"no", "peer", "open", "ENOENT", "EAGAIN"}
  /\ {saw, made, emptied, relabelled} \subseteq BOOLEAN

Kept == ~emptied
Labels == ~relabelled
Checked == ended = "peer" => saw \/ made
NoGone == ended # "ENOENT"

NotReachPeerFirst == ~(pc = "make" /\ There)
NotReachPeersFile == ~(ended = "peer" /\ starts > 1)
NotReachMine == ~(ended = "open" /\ makes = Makes)
NotReachGaveUp == ended # "EAGAIN"
====
