---- MODULE FileRights ----
(* A single file that is renamed is never open to more people than before, whatever the metadata store
   refuses and wherever the kernel stops, and neither is the file that it replaces (#2955). A later
   start finishes or undoes what is left. With Moves by one native move, as in Chrome, which has no
   record in the journal; else by a copy, on a root of its own, with one (j).

   The file "old" (O) has content "src", an owner and mode "src" and the inode number "src", which only
   its row in the metadata knows. It is renamed to "new" (N). There is nothing (Over = "none"), another
   user's file with the content "tgt" (Over = "file"), or a link (Over = "link"), which is a row alone.
   A file without rights in a row is "open": it gets its owner from the folder and mode 644.

   A row: here, own (its rights), num, arr (arriving: the row is that of a file on its way from O), was
   (the rights to go back to), told (the row knows the size and time of the file that is replaced).
   own is "both" when only those may read who may read the source and the target (narrowed()).

   Hand     handFile(): N gets the rights before the file is there, in the row with arr (FixHand), and
            O gets a row with its number if it has none. Over another file they are "both" (FixBoth),
            else those of O. If the store refuses this, nothing has moved. If the rights are the same
            already there is no such step, and nothing here to protect.
   Move     the native move. MoveFail: the browser has locked the file. Then Undo: N gets its rights
            back (retract), or, if the store refuses that, they are held in memory (held).
   Commit   meta.move: O's row goes to N, and O keeps a mark. Lost: it is stored, but the reply is an
            error. Refused: commitHeld() reads O's row. If it is a mark, the move was stored (FixLanded).
            Else, over another file, whose content is gone, the rights of the source are held in memory
            and the rename is left as it is. Else the file moves back (moveBack), if there is nothing at
            O now (FixLook), and then Undo.
   Chmod, Make, Unmake, Remove, Write: what users do: a new mode for N, which ends arr (FixTouched), a
            new file at O, which may take over the number in O's row, that file removed, by the kernel
            or around it, N removed, new bytes in N.
   Stop     the kernel ends: held is forgotten. Boot: a start with no other tab finishes the row with
            arr (finishArrival): if there is no file at N, or if it has the size and time of the one
            that was to be replaced (FixTold), the rights go back. If nothing is at O, and its row still
            has the number (FixNumber), that row goes to N, with the rights that arr knows. Else N keeps
            the rights it has. A refusal leaves the row for the next start, and what is known to be
            right is held in memory. Then reconcile() removes the rows without a file, but not those two
            (FixWaiting). Shared: a start with other tabs, or another tab that goes on: it does nothing.
   Peer     another tab starts while this one renames. It leaves the row alone (FixPeer).
   CIntend, CHand, Copy, CopyFail, CUndo, CRetire, CCommit, Release, Clean: the copy (privateCopied,
            commitPrivateFile). N gets its rights in the same way, but without arr, since the journal
            has the record. The mark that CCommit leaves at O has the rights of the source (FixLeft),
            until Clean has removed the copied file there. A refusal leaves the record, and the next
            start copies again or cleans (Replay), or hides O if it can't (hidden, deferReplay): what
            fails once there was a stop isn't undone (Again, Deferred).
   Fill     from now on the store refuses every write, until there is Room again.

   Private: while calls are served, the content "src" is only open to those who may read it: at O and N
   its row has "src" or "both", or what a user set since. The same for "tgt".
   Settled: once no row has arr, the journal is empty and no user did anything, the rename has happened
   as a whole, with the number, or not at all. Kept: no start undoes a mode that a user set. Whole: no
   content is lost but that of the file that is replaced. Numbers: N never gets the number of a file
   made later.

   Left out: what users do to a copy whose record is left (RenameJournal); another rename of one of the
   two names at the same time; older kernels, which don't know arr: with one of them the rights stay as
   they are. The owner in "both" is that of the source, who can change the mode: after a stop between
   Hand and Move, and until a start with no other tab, that is the mode of the file that was to be
   replaced.

   Bounds: one rename, Stops stops, Users things that users do.

   Code (compared with this model; `npm run models -- --stamp FileRights` after comparing again):
     src/fs/handed-rights.ts narrowed 8e23af09
     src/fs/handed-rights.ts arrive af3bc9d5
     src/fs/handed-rights.ts arrived 70c0acf7
     src/fs/handed-rights.ts retract 3ac6520e
     src/fs/handed-rights.ts stillGiven b234da0e
     src/fs/handed-rights.ts withRights 54126db9
     src/fs/opfs.ts occupied 896979f5
     src/fs/opfs.ts OpfsFs.moveTo a47e8043
     src/fs/opfs.ts OpfsFs.handFile d99727aa
     src/fs/opfs.ts OpfsFs.holdGiven d8bcf671
     src/fs/opfs.ts OpfsFs.toldApart 2f8f4a6b
     src/fs/opfs.ts OpfsFs.moveBack b14c82b6
     src/fs/opfs.ts OpfsFs.privateCopied b070f737
     src/fs/opfs.ts OpfsFs.commitPrivateFile 6524b9ed
     src/fs/opfs.ts OpfsFs.resumeCopiedTree c6b99be4
     src/fs/opfs.ts OpfsFs.cleanSource 2579776e
     src/fs/opfs.ts OpfsFs.commitHeld d15537fd
     src/fs/opfs.ts OpfsFs.finishArrivals 1537b66e
     src/fs/opfs.ts OpfsFs.finishArrival b28d758c
     src/fs/opfs.ts OpfsFs.reconcile 5e93ba71
     src/fs/opfs.ts OpfsFs.chmod 06154ad0
     src/fs/opfs.ts OpfsFs.chmodIdentified b8515be6
     src/fs/opfs.ts OpfsFs.chown f45351ba
*)
EXTENDS Naturals

CONSTANTS Moves, Over, Stops, Users, FixHand, FixBoth, FixLanded, FixLook, FixTouched, FixTold, FixNumber,
          FixWaiting, FixPeer, FixLeft

O == "old"
N == "new"

None == [here |-> FALSE, own |-> "open", num |-> "none", arr |-> FALSE, was |-> "open", told |-> FALSE]
Source == [None EXCEPT !.here = TRUE, !.own = "src", !.num = "src"]
Target == [None EXCEPT !.here = TRUE, !.own = "tgt", !.num = "tgt"]
Mark == [None EXCEPT !.here = TRUE, !.num = "mark"]

VARIABLES at, row, held, pc, full, stops, users, touched, set, before, lost, did, j, hidden
vars == <<at, row, held, pc, full, stops, users, touched, set, before, lost, did, j, hidden>>

Init ==
  /\ at = [n \in {O, N} |-> IF n = O THEN "src" ELSE IF Over = "file" THEN "tgt" ELSE "none"]
  /\ row = [n \in {O, N} |-> IF n = O THEN Source ELSE IF Over = "none" THEN None ELSE Target]
  /\ held = "none" /\ pc = "start" /\ full \in BOOLEAN /\ stops = 0 /\ users = 0
  /\ touched = FALSE /\ set = FALSE /\ before = None /\ lost = FALSE /\ did = {}
  /\ j = "none" /\ hidden = FALSE

Handed == [None EXCEPT !.here = TRUE, !.num = row[N].num, !.arr = TRUE, !.was = row[N].own,
                       !.told = Over = "file",
                       !.own = IF Over = "file" /\ FixBoth THEN "both" ELSE "src"]

Hand ==
  /\ Moves /\ pc = "start"
  /\ before' = row[N]
  /\ IF ~FixHand THEN pc' = "move" /\ UNCHANGED row
     ELSE IF full THEN pc' = "idle" /\ UNCHANGED row
     ELSE pc' = "move" /\ row' = [row EXCEPT ![N] = Handed]
  /\ UNCHANGED <<at, held, full, stops, users, touched, set, lost, did>>

Move == /\ pc = "move" /\ pc' = "commit"
        /\ at' = [at EXCEPT ![N] = "src", ![O] = "none"]
        /\ UNCHANGED <<row, held, full, stops, users, touched, set, before, lost, did>>
MoveFail == /\ pc = "move" /\ pc' = "undo"
            /\ UNCHANGED <<at, row, held, full, stops, users, touched, set, before, lost, did>>

Undo ==
  /\ pc = "undo" /\ pc' = "idle"
  /\ IF ~full THEN row' = [row EXCEPT ![N] = before] /\ UNCHANGED held
     ELSE /\ held' = (IF Over # "none" THEN before.own ELSE held) /\ UNCHANGED row
  /\ UNCHANGED <<at, full, stops, users, touched, set, before, lost, did>>

Commit ==
  /\ pc = "commit"
  /\ IF full THEN pc' = "refused" /\ UNCHANGED row
     ELSE /\ row' = [row EXCEPT ![N] = Source, ![O] = Mark]
          /\ pc' \in {"idle", "refused"}
  /\ UNCHANGED <<at, held, full, stops, users, touched, set, before, lost, did>>

Refused ==
  /\ pc = "refused"
  /\ IF (FixLanded /\ row[O].num = "mark") \/ (FixLook /\ Over # "file" /\ at[O] # "none")
     THEN pc' = "idle" /\ UNCHANGED <<at, held, lost, did>>
     ELSE IF Over = "file"
     THEN pc' = "idle" /\ held' = (IF row[N].arr THEN "src" ELSE held) /\ UNCHANGED <<at, lost, did>>
     ELSE /\ pc' = "undo" /\ at' = [at EXCEPT ![O] = "src", ![N] = "none"]
          /\ lost' = (at[O] # "none") /\ did' = did \cup {"back"} /\ UNCHANGED held
  /\ UNCHANGED <<row, full, stops, users, touched, set, before>>
BackFail == /\ pc = "refused" /\ Over # "file" /\ row[O].num # "mark" /\ pc' = "idle"
            /\ UNCHANGED <<at, row, held, full, stops, users, touched, set, before, lost, did>>

User == users < Users /\ users' = users + 1 /\ touched' = TRUE
Chmod == /\ pc = "idle" /\ ~full /\ at[N] \notin {"none", "gone"} /\ User
         /\ row' = [row EXCEPT ![N].here = TRUE, ![N].own = "usr", ![N].arr = @ /\ ~FixTouched]
         /\ held' = "none" /\ set' = TRUE
         /\ UNCHANGED <<at, pc, full, stops, before, lost, did>>
Make == /\ pc \in {"idle", "refused", "commit"} /\ at[O] = "none" /\ User
        /\ at' = [at EXCEPT ![O] = "made"]
        /\ IF full THEN UNCHANGED row
           ELSE \E num \in {"made", IF row[O].num = "src" THEN "src" ELSE "made"} :
                  row' = [row EXCEPT ![O] = [None EXCEPT !.here = TRUE, !.own = "made", !.num = num]]
        /\ UNCHANGED <<held, pc, full, stops, set, before, lost, did>>
Unmake == /\ pc = "idle" /\ at[O] = "made" /\ User
          /\ at' = [at EXCEPT ![O] = "none"]
          /\ row' \in {row, IF full THEN row ELSE [row EXCEPT ![O] = None]}
          /\ UNCHANGED <<held, pc, full, stops, set, before, lost, did>>
Remove == /\ pc = "idle" /\ at[N] \notin {"none", "gone"} /\ ~full /\ User
          /\ at' = [at EXCEPT ![N] = "gone"] /\ row' = [row EXCEPT ![N] = None]
          /\ held' = "none" /\ set' = FALSE
          /\ UNCHANGED <<pc, full, stops, before, lost, did>>
Write == /\ pc = "idle" /\ at[N] \notin {"none", "gone"} /\ row[N].told /\ User
         /\ row' = [row EXCEPT ![N].told = FALSE]
         /\ UNCHANGED <<at, held, pc, full, stops, set, before, lost, did>>

There(n) == at[n] \notin {"none", "gone"}
Same == row[N].told /\ (at[N] = "tgt" \/ ~FixTold)
Back == ~There(N) \/ Same
Finishes == There(N) /\ ~Same /\ ~There(O) /\ row[O].here
            /\ row[O].num # "mark" /\ (row[O].num = "src" \/ ~FixNumber)
Ended(own) == [row[N] EXCEPT !.own = own, !.arr = FALSE, !.was = "open", !.told = FALSE]
Finished ==
  IF ~row[N].arr THEN row
  ELSE IF Back
       THEN [row EXCEPT ![N] = IF There(N) \/ Over = "link" THEN Ended(row[N].was) ELSE None]
  ELSE IF Finishes THEN [row EXCEPT ![N] = [row[O] EXCEPT !.own = "src"], ![O] = Mark]
  ELSE [row EXCEPT ![N] = Ended(row[N].own)]
Known == IF ~row[N].arr \/ ~There(N) THEN "none"
         ELSE IF Same THEN row[N].was ELSE IF Finishes THEN "src" ELSE "none"
Done == IF ~row[N].arr THEN {} ELSE IF Same THEN {"restored"} ELSE IF Finishes THEN {"finished"} ELSE {}
Swept(rows) ==
  [n \in {O, N} |-> IF There(n) \/ (n = N /\ Over = "link" /\ at[N] = "none") THEN rows[n] ELSE None]

Stop == /\ pc # "start" /\ stops < Stops
        /\ stops' = stops + 1 /\ pc' = "boot" /\ held' = "none" /\ full' \in BOOLEAN
        /\ hidden' = FALSE /\ UNCHANGED j
        /\ UNCHANGED <<at, row, users, touched, set, before, lost, did>>
Boot ==
  /\ Moves /\ pc = "boot" /\ pc' = "idle"
  /\ IF full
     THEN /\ held' = Known /\ UNCHANGED did
          /\ row' \in {row, IF row[N].arr /\ FixWaiting THEN row ELSE Swept(row)}
     ELSE row' = Swept(Finished) /\ did' = did \cup Done /\ UNCHANGED held
  /\ UNCHANGED <<at, full, stops, users, touched, set, before, lost>>
Shared == /\ Moves /\ pc = "boot" /\ pc' = "idle"
          /\ UNCHANGED <<at, row, held, full, stops, users, touched, set, before, lost, did>>
Peer ==
  /\ ~FixPeer /\ pc \in {"move", "commit"} /\ ~full
  /\ row' = Finished
  /\ UNCHANGED <<at, held, pc, full, stops, users, touched, set, before, lost, did>>

Fill == /\ ~full /\ pc # "start" /\ full' = TRUE
        /\ UNCHANGED <<at, row, held, pc, stops, users, touched, set, before, lost, did>>
Room == /\ full /\ pc = "idle" /\ full' = FALSE
        /\ UNCHANGED <<at, row, held, pc, stops, users, touched, set, before, lost, did>>

CIntend ==
  /\ ~Moves /\ pc = "start"
  /\ IF full THEN pc' = "idle" /\ UNCHANGED j ELSE pc' = "chand" /\ j' = "copy"
  /\ UNCHANGED <<at, row, before, hidden, held>>
Again == stops > 0
Deferred == pc' = "idle" /\ hidden' = TRUE
CHand ==
  /\ pc = "chand" /\ before' = (IF Again THEN before ELSE row[N])
  /\ IF full THEN /\ IF Again THEN Deferred ELSE pc' = "cretire" /\ UNCHANGED hidden
                  /\ UNCHANGED row
     ELSE /\ pc' = "copy" /\ UNCHANGED hidden
          /\ row' = IF FixHand THEN [row EXCEPT ![N] = [Handed EXCEPT !.arr = FALSE, !.told = FALSE]] ELSE row
  /\ UNCHANGED <<at, j, held>>
Copy == /\ pc = "copy" /\ pc' = "ccommit" /\ at' = [at EXCEPT ![N] = "src"]
        /\ UNCHANGED <<row, before, j, hidden, held>>
CopyFail == /\ pc = "copy"
            /\ IF Again THEN Deferred ELSE pc' = "cundo" /\ UNCHANGED hidden
            /\ UNCHANGED <<at, row, before, j, held>>
CUndo ==
  /\ pc = "cundo"
  /\ IF full THEN /\ pc' = "idle" /\ held' = (IF Over # "none" THEN before.own ELSE held) /\ UNCHANGED row
     ELSE pc' = "cretire" /\ row' = [row EXCEPT ![N] = before] /\ UNCHANGED held
  /\ UNCHANGED <<at, before, j, hidden>>
CRetire == /\ pc = "cretire" /\ pc' = "idle" /\ j' = (IF full THEN j ELSE "none")
           /\ UNCHANGED <<at, row, before, hidden, held>>
Left == [Mark EXCEPT !.own = IF FixLeft THEN "src" ELSE "open"]
CCommit ==
  /\ pc = "ccommit"
  /\ IF full THEN /\ IF Again THEN Deferred /\ UNCHANGED held
                     ELSE /\ pc' = "idle" /\ held' = (IF Over = "file" THEN "src" ELSE held)
                          /\ UNCHANGED hidden
                  /\ UNCHANGED row
     ELSE pc' = "release" /\ row' = [row EXCEPT ![N] = Source, ![O] = Left] /\ UNCHANGED <<held, hidden>>
  /\ UNCHANGED <<at, before, j>>
Release ==
  /\ pc = "release"
  /\ IF full THEN pc' = "idle" /\ hidden' = Again /\ UNCHANGED j
     ELSE pc' = "clean" /\ j' = "clean" /\ hidden' = TRUE
  /\ UNCHANGED <<at, row, before, held>>
Clean ==
  /\ pc = "clean" /\ pc' = "idle"
  /\ at' = [at EXCEPT ![O] = "none"]
  /\ IF full THEN UNCHANGED <<row, j, hidden>>
     ELSE row' = [row EXCEPT ![O] = Mark] /\ j' = "none" /\ hidden' = FALSE
  /\ UNCHANGED <<before, held>>
Replay ==
  /\ ~Moves /\ pc = "boot"
  /\ pc' = IF full \/ j = "none" THEN "idle"
           ELSE IF j = "clean" THEN "clean" ELSE IF row[O].num = "mark" THEN "release" ELSE "chand"
  /\ hidden' = (j # "none" /\ (full \/ j = "clean"))
  /\ UNCHANGED <<at, row, before, j, held>>
Copies == /\ CIntend \/ CHand \/ Copy \/ CopyFail \/ CUndo \/ CRetire \/ CCommit \/ Release \/ Clean \/ Replay
          /\ UNCHANGED <<full, stops, users, touched, set, lost, did>>

Natives == /\ \/ Hand \/ Move \/ MoveFail \/ Undo \/ Commit \/ Refused \/ BackFail
              \/ (Moves /\ (Chmod \/ Make \/ Unmake \/ Remove \/ Write))
              \/ Boot \/ Shared \/ Peer \/ Fill \/ Room
           /\ UNCHANGED <<j, hidden>>
Next == Natives \/ Copies \/ Stop

Spec == Init /\ [][Next]_vars

View(n) == IF n = N /\ held # "none" THEN held ELSE row[n].own
Private == pc \notin {"start", "boot"} =>
             \A n \in {O, N} : at[n] \in {"src", "tgt"} /\ ~(n = O /\ hidden)
                                => View(n) \in {at[n], "both", "usr"}
AsBefore == /\ at[O] = "src" /\ row[O] = Source
            /\ at[N] = (IF Over = "file" THEN "tgt" ELSE "none")
            /\ row[N] = (IF Over = "none" THEN None ELSE Target)
Renamed == at[N] = "src" /\ row[N] = Source /\ at[O] = "none"
Settled == (pc = "idle" /\ ~row[N].arr /\ j = "none" /\ ~touched) => AsBefore \/ Renamed
Kept == set => View(N) = "usr"
Whole == ~lost /\ (at[N] # "gone" => \E n \in {O, N} : at[n] = "src")
Numbers == row[N].num # "made"
NotFinished == "finished" \notin did
NotRestored == "restored" \notin did
NotBack == ~(pc = "idle" /\ "back" \in did)
NotReplayed == ~(Again /\ pc = "ccommit")
====
