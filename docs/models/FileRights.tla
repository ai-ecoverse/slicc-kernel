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
   Commit   meta.move (moveRecord): O's row goes to N, and O keeps a mark, but only if it is the row that
            the rename started with (FixOwn, startedWith), as its number and made tell. Another tab may have made
            a new file at O since. Then that row stays, and N gets the rights that the rename knows, with
            a new number (Beside, moveBeside). Lost: it is stored, but the reply is an
            error. Refused: commitHeld() reads O's row. If it is a mark, the move was stored (FixLanded).
            Else, over another file, whose content is gone, the rights of the source are held in memory
            and the rename is left as it is. Else the file moves back (moveBack), if there is nothing at
            O now (FixLook) and O's row is still its own (FixHome), and then Undo.
   Ask, Chmod, Make, Unmake, Remove, Write, Replace: what users do, in any tab: a new mode for N, which
            ends arr (FixTouched), a new file at O (Make), whose rights come in a second step (Stamp). If
            there still is a row at O, its number and a mark of its own (made) say that the new one isn't that
            row (FixRecord, newRecord, prepareCreation), that file
            removed, by the kernel or around it, N removed, new bytes in N, another file renamed to N.
            Ask is the look before a new mode, owner or name (replacement(), steady()): while N still is
            the file to be replaced, it is refused (EBUSY, FixOwner), and so is a change that finds
            another arr than Ask did (changeRights(), FixAgain). Ask waits a while before it refuses, and
            goes on if N is another file by then, or refuses if the owner in N's row is another one.
   Land     a tab that ends in Move may leave the move with the browser (late), which still does it, or not.
            So whoever finds the row with arr first waits a while and looks again (FixLate, landed()). With
            Slow it can take longer than that. So who takes the row back while the file is at O leaves a
            record of that (due, takenBack()), and looks once more some seconds later (LookAgain,
            landedLate()), or a start does; by then the browser is done. If the file has come, N gets its
            rights and, if O still has the row, the number (FixSecond). A start keeps that row (FixKept).
            Nobody asks, removes or replaces N before that first look (seen(), finishedAt()).
            If the file that was replaced had the same size and time (tells), only that row says that the
            file has come. Without it, it is missed.
   Stop     the kernel ends: held is forgotten. Boot: a start with no other tab finishes the row with
            arr (finishArrival): if there is no file at N, or if it has the size and time of the one
            that was to be replaced (FixTold), or if O has those of the file that was to be renamed
            (FixStamp, unmovedYet), the rights go back. If nothing is at O, and its row still
            has the number (FixNumber), that row goes to N, with the rights that arr knows. Else N keeps
            the rights it has. A refusal leaves the row for the next start, and what is known to be
            right is held in memory. Then reconcile() removes the rows without a file, but not those two
            (FixWaiting). Shared: a start with other tabs, or another tab that goes on: it does nothing yet.
   Look     a program in another tab looks at N (seen(), takeOver()). If the tab that arr names has ended
            (FixPeer), this tab does what a start does, and holds what is known to be right if it can't.
            Settle: the write. It leaves N's row alone if it isn't the one that Look saw (FixGiven), and
            both if O's row isn't (FixSame, land()).
   CIntend, CHand, Copy, CopyFail, CUndo, CRetire, CCommit, Release, Clean: the copy (privateCopied,
            commitPrivateFile). N gets its rights in the same way, but without arr, since the journal
            has the record. The mark that CCommit leaves at O has the rights of the source (FixLeft),
            until Clean has removed the copied file there. A refusal leaves the record, and the next
            start copies again or cleans (Replay), or hides O if it can't (hidden, deferReplay): what
            fails once there was a stop isn't undone (Again, Deferred).
   Fill     from now on the store refuses every write, until there is Room again.

   Private: while calls are served, the content "src" is only open to those who may read it: at O and N
   its row has "src" or "both", or what a user set since. The same for "tgt".
   Settled: once no row has arr, no second look is due, the journal is empty and no user did anything, the rename has happened
   as a whole, with the number, or not at all. Kept: no start undoes a mode that a user set. Whole: no
   content is lost but that of the file that is replaced. Numbers: N never gets the number of a file
   made later. Theirs: the owner of the source never changes the mode of the file that is to be replaced.
   Others: a file made at O or renamed to N after the tab ended keeps its rights (mine).

   Left out: what users do to a copy whose record is left (RenameJournal); another rename of one of the
   two names at the same time; older kernels, which don't know arr: with one of them the rights stay as
   they are, and a new file that such a kernel makes at O may take over O's number. A tab that is open but
   whose rename was refused: the other tabs leave its row alone until it ends. The tab that renames makes
   nothing at O before Commit (movedOff). A new mode or owner for O before Move goes along, since the number
   stays; a file without a number of its own is told by its rights, and if they changed, by a look at O
   (stillOwn). The number of a file that replaces a mark, which it takes (InodeNumbers). A move that the
   browser does after the second look. With Slow, N has the rights of the file that was replaced from the move
   until that look (Unseen), and a user who renames N meanwhile takes them along.

   Bounds: one rename, Stops stops, Users things that users do, one tab at a time that settles (the others
   wait for the lock of the tab that ended). FixOwner to FixHome are TRUE but where a configuration
   replaces them by Off.

   Code (compared with this model; `npm run models -- --stamp FileRights` after comparing again):
     src/fs/handed-rights.ts narrowed 8e23af09
     src/fs/handed-rights.ts arrive af3bc9d5
     src/fs/handed-rights.ts arrived 70c0acf7
     src/fs/handed-rights.ts retract 3ac6520e
     src/fs/handed-rights.ts stillGiven b234da0e
     src/fs/handed-rights.ts withRights 54126db9
     src/fs/opfs.ts occupied 896979f5
     src/fs/opfs.ts OpfsFs.moveTo eaf4ea13
     src/fs/opfs.ts OpfsFs.handFile dfe31ab7
     src/fs/opfs.ts OpfsFs.holdGiven d8bcf671
     src/fs/opfs.ts OpfsFs.toldApart e5c22c7c
     src/fs/opfs.ts OpfsFs.moveBack e7cfb9c8
     src/fs/opfs.ts OpfsFs.moveRecord 092378cc
     src/fs/opfs.ts OpfsFs.stillOwn 245a1eff
     src/fs/opfs.ts OpfsFs.moveBeside e303c90d
     src/fs/opfs.ts OpfsFs.stampNew 651092fb
     src/fs/opfs.ts OpfsFs.prepareCreation d23f17ac
     src/fs/opfs.ts startedWith 132c1cbf
     src/fs/opfs.ts newRecord e8c9eb30
     src/fs/opfs.ts OpfsFs.privateCopied 7d12d820
     src/fs/opfs.ts OpfsFs.commitPrivateFile 6524b9ed
     src/fs/opfs.ts OpfsFs.resumeCopiedTree c6b99be4
     src/fs/opfs.ts OpfsFs.cleanSource 2579776e
     src/fs/opfs.ts OpfsFs.commitHeld d15537fd
     src/fs/opfs.ts OpfsFs.finishArrivals a387effc
     src/fs/opfs.ts OpfsFs.finishArrival 48b13772
     src/fs/opfs.ts OpfsFs.landed 33617a53
     src/fs/opfs.ts OpfsFs.takenBack 274f23a1
     src/fs/opfs.ts OpfsFs.lookAgain 06e7b0e7
     src/fs/opfs.ts OpfsFs.cameLate 8108a96c
     src/fs/opfs.ts OpfsFs.landedLate a307d9f4
     src/fs/opfs.ts OpfsFs.finishedAt e5c99d56
     src/fs/opfs.ts OpfsFs.land 4003058d
     src/fs/opfs.ts OpfsFs.seen f324be58
     src/fs/opfs.ts OpfsFs.takeOver c6378076
     src/fs/opfs.ts OpfsFs.unmovedYet cfee45e5
     src/fs/opfs.ts OpfsFs.replacement 2ca2d1bc
     src/fs/opfs.ts OpfsFs.changeRights 0fc56729
     src/fs/opfs.ts OpfsFs.steady fcef3c25
     src/fs/remote.ts RemoteWatch.ifGone eb89413c
     src/fs/opfs.ts OpfsFs.reconcile e710b8b9
     src/fs/opfs.ts OpfsFs.chmod dedda8b7
     src/fs/opfs.ts OpfsFs.chmodIdentified 199864b8
     src/fs/opfs.ts OpfsFs.chown 78309cd8
*)
EXTENDS Naturals

CONSTANTS Moves, Over, Slow, Stops, Users, FixHand, FixBoth, FixLanded, FixLook, FixTouched, FixTold, FixNumber,
          FixWaiting, FixPeer, FixLeft

O == "old"
N == "new"

Off == FALSE
FixOwner == TRUE
FixStamp == TRUE
FixGiven == TRUE
FixSame == TRUE
FixAgain == TRUE
FixOwn == TRUE
FixRecord == TRUE
FixHome == TRUE
FixLate == TRUE
FixSecond == TRUE
FixKept == TRUE

None == [here |-> FALSE, own |-> "open", num |-> "none", arr |-> FALSE, was |-> "open", told |-> FALSE]
Source == [None EXCEPT !.here = TRUE, !.own = "src", !.num = "src"]
Target == [None EXCEPT !.here = TRUE, !.own = "tgt", !.num = "tgt"]
Mark == [None EXCEPT !.here = TRUE, !.num = "mark"]

VARIABLES at, row, held, pc, full, stops, users, touched, set, before, lost, did, j, hidden, take, mine, ask, making, late, due
vars == <<at, row, held, pc, full, stops, users, touched, set, before, lost, did, j, hidden, take, mine, ask, making, late, due>>

Init ==
  /\ at = [n \in {O, N} |-> IF n = O THEN "src" ELSE IF Over = "file" THEN "tgt" ELSE "none"]
  /\ row = [n \in {O, N} |-> IF n = O THEN Source ELSE IF Over = "none" THEN None ELSE Target]
  /\ held = "none" /\ pc = "start" /\ full \in BOOLEAN /\ stops = 0 /\ users = 0
  /\ touched = FALSE /\ set = FALSE /\ before = None /\ lost = FALSE /\ did = {}
  /\ j = "none" /\ hidden = FALSE /\ take = [on |-> FALSE] /\ mine = {} /\ ask = [on |-> FALSE]
  /\ making = FALSE /\ late = FALSE /\ due = [on |-> FALSE]

Waits == FixLate /\ ((late /\ ~Slow) \/ (Slow /\ row[N].arr /\ stops > 0))

Handed(told) == [None EXCEPT !.here = TRUE, !.num = row[N].num, !.arr = TRUE, !.was = row[N].own,
                       !.told = told,
                       !.own = IF Over = "file" /\ FixBoth THEN "both" ELSE "src"]

Hand ==
  /\ Moves /\ pc = "start"
  /\ before' = row[N]
  /\ IF ~FixHand THEN pc' = "move" /\ UNCHANGED row
     ELSE IF full THEN pc' = "idle" /\ UNCHANGED row
     ELSE pc' = "move" /\ \E told \in {FALSE, Over = "file"} : row' = [row EXCEPT ![N] = Handed(told)]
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

Own == row[O].num = "src"
Commit ==
  /\ pc = "commit"
  /\ IF FixOwn /\ ~Own THEN pc' = "beside" /\ UNCHANGED row
     ELSE IF full THEN pc' = "refused" /\ UNCHANGED row
     ELSE /\ row' = [row EXCEPT ![N] = [row[O] EXCEPT !.here = TRUE], ![O] = Mark]
          /\ pc' \in {"idle", "refused"}
  /\ UNCHANGED <<at, held, full, stops, users, touched, set, before, lost, did>>
Beside ==
  /\ pc = "beside"
  /\ IF full THEN pc' = "refused" /\ UNCHANGED row
     ELSE /\ row' = [row EXCEPT ![N] = [Source EXCEPT !.num = "fresh"]]
          /\ pc' \in {"idle", "refused"}
  /\ did' = did \cup {"beside"}
  /\ UNCHANGED <<at, held, full, stops, users, touched, set, before, lost>>

Refused ==
  /\ pc = "refused"
  /\ IF (FixLanded /\ row[O].num = "mark") \/ (FixLook /\ Over # "file" /\ at[O] # "none")
     THEN pc' = "idle" /\ UNCHANGED <<at, held, lost, did>>
     ELSE IF FixHome /\ Over # "file" /\ ~Own
     THEN pc' = "idle" /\ UNCHANGED <<at, held, lost, did>>
     ELSE IF Over = "file"
     THEN pc' = "idle" /\ held' = (IF row[N].arr THEN "src" ELSE held) /\ UNCHANGED <<at, lost, did>>
     ELSE /\ pc' = "undo" /\ at' = [at EXCEPT ![O] = "src", ![N] = "none"]
          /\ lost' = (at[O] # "none") /\ did' = did \cup {"back"} /\ UNCHANGED held
  /\ UNCHANGED <<row, full, stops, users, touched, set, before>>
BackFail == /\ pc = "refused" /\ Over # "file" /\ row[O].num # "mark" /\ pc' = "idle"
            /\ UNCHANGED <<at, row, held, full, stops, users, touched, set, before, lost, did>>

There(n) == at[n] \notin {"none", "gone"}
Same == \/ row[N].told /\ (at[N] = "tgt" \/ ~FixTold)
        \/ FixStamp /\ Over = "file" /\ at[O] = "src"
Hers == held = "none" /\ row[N].own \in {"both", "src"}

User == users < Users /\ users' = users + 1 /\ touched' = TRUE
Arriving == IF row[N].arr THEN <<row[N].was, row[N].told>> ELSE <<>>
Ask == /\ Moves /\ pc \in {"start", "move", "commit", "refused", "idle"} /\ There(N) /\ at[N] # "oth"
       /\ ~ask.on /\ users < Users /\ ~Waits
       /\ ~(FixOwner /\ Over = "file" /\ row[N].arr /\ held = "none" /\ Same)
       /\ ask' = [on |-> TRUE, known |-> Arriving]
       /\ UNCHANGED <<at, row, held, pc, full, stops, users, touched, set, before, lost, did>>
Chmod == /\ ask.on /\ ask' = [on |-> FALSE] /\ pc # "boot" /\ ~full /\ There(N) /\ at[N] # "oth" /\ User
         /\ IF FixAgain /\ Over = "file" /\ row[N].arr /\ Arriving # ask.known
            THEN UNCHANGED <<row, did, held, set>>
            ELSE /\ row' = [row EXCEPT ![N].here = TRUE, ![N].own = "usr", ![N].arr = @ /\ ~FixTouched]
                 /\ did' = IF Hers /\ at[N] = "tgt" THEN did \cup {"theirs"} ELSE did
                 /\ held' = "none" /\ set' = (pc = "idle")
         /\ UNCHANGED <<at, pc, full, stops, before, lost>>
Make == /\ pc \in {"idle", "refused", "commit", "beside"} /\ at[O] = "none" /\ User
        /\ at' = [at EXCEPT ![O] = "made"] /\ making' = TRUE
        /\ UNCHANGED <<row, held, pc, full, stops, set, before, lost, did>>
Stamp == /\ making /\ at[O] = "made" /\ making' = FALSE
         /\ IF full THEN UNCHANGED row
            ELSE row' = [row EXCEPT ![O] = [None EXCEPT !.here = TRUE, !.own = "made",
                                                        !.num = IF Own /\ ~FixRecord THEN "src" ELSE "made"]]
         /\ UNCHANGED <<at, held, pc, full, stops, users, touched, set, before, lost, did>>
Unmake == /\ pc \in {"idle", "refused", "commit", "beside"} /\ at[O] = "made" /\ ~making /\ User
          /\ at' = [at EXCEPT ![O] = "none"]
          /\ row' \in {row, IF full THEN row ELSE [row EXCEPT ![O] = None]}
          /\ UNCHANGED <<held, pc, full, stops, set, before, lost, did>>
Remove == /\ pc = "idle" /\ ~Waits /\ at[N] \notin {"none", "gone"} /\ ~full /\ User
          /\ at' = [at EXCEPT ![N] = "gone"] /\ row' = [row EXCEPT ![N] = None]
          /\ held' = "none" /\ set' = FALSE
          /\ UNCHANGED <<pc, full, stops, before, lost, did>>
Write == /\ pc \in {"move", "idle"} /\ ~Waits /\ There(N) /\ row[N].told /\ User
         /\ row' = [row EXCEPT ![N].told = FALSE]
         /\ UNCHANGED <<at, held, pc, full, stops, set, before, lost, did>>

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
  [n \in {O, N} |-> IF There(n) \/ (n = O /\ due.on /\ FixKept) \/ (n = N /\ Over = "link" /\ at[N] = "none") THEN rows[n] ELSE None]

Stop == /\ pc # "start" /\ stops < Stops
        /\ stops' = stops + 1 /\ pc' = "boot" /\ held' = "none" /\ full' \in BOOLEAN
        /\ hidden' = FALSE /\ UNCHANGED j /\ late' \in {late, late \/ (Moves /\ pc = "move")}
        /\ take' = [on |-> FALSE] /\ ask' = [on |-> FALSE]
        /\ UNCHANGED <<at, row, users, touched, set, before, lost, did, mine, making>>
Land ==
  /\ late /\ late' = FALSE /\ at' \in {at, [at EXCEPT ![N] = "src", ![O] = "none"]}
  /\ set' = (set /\ at' = at)
  /\ UNCHANGED <<row, held, pc, full, stops, users, touched, before, lost, did, j, hidden, take, mine, ask,
                 making, due>>
Live == at[O] = "none" /\ row[O].num = "src"
LookAgain ==
  /\ due.on /\ ~late /\ ~full /\ pc = "idle" /\ ~row[N].arr /\ due' = [on |-> FALSE]
  /\ IF ~FixSecond \/ at[N] # "src" \/ at[O] = "src" THEN UNCHANGED <<row, did, set, held>>
     ELSE IF Live THEN /\ row' = [row EXCEPT ![N] = [row[O] EXCEPT !.own = "src"], ![O] = Mark]
                       /\ did' = did \cup {"again"} /\ set' = FALSE /\ held' = "none"
     ELSE IF due.tells THEN /\ row' = [row EXCEPT ![N].here = TRUE, ![N].own = "src"]
                            /\ did' = did \cup {"again"} /\ set' = FALSE /\ held' = "none"
     ELSE did' = did \cup {"missed"} /\ UNCHANGED <<row, set, held>>
  /\ UNCHANGED <<at, pc, full, stops, users, touched, before, lost, j, hidden, take, mine, ask, making, late>>
Boot ==
  /\ Moves /\ pc = "boot" /\ (Slow \/ ~Waits) /\ pc' = "idle" /\ making' = FALSE
  /\ IF full
     THEN /\ held' = Known /\ UNCHANGED did
          /\ row' \in {row, IF row[N].arr /\ FixWaiting THEN row ELSE Swept(row)}
     ELSE row' = Swept(Finished) /\ did' = did \cup Done /\ UNCHANGED held
  /\ UNCHANGED <<at, full, stops, users, touched, set, before, lost>>
Shared == /\ Moves /\ pc = "boot" /\ pc' = "idle"
          /\ UNCHANGED <<at, row, held, full, stops, users, touched, set, before, lost, did>>

Replace == /\ pc = "idle" /\ ~Waits /\ There(N) /\ ~full /\ User
           /\ at' = [at EXCEPT ![N] = "oth"]
           /\ row' = [row EXCEPT ![N] = [None EXCEPT !.here = TRUE, !.own = "oth", !.num = "oth"]]
           /\ mine' = mine \cup {N} /\ held' = "none" /\ set' = FALSE
           /\ UNCHANGED <<pc, full, stops, before, lost, did, take, ask, making>>
Began == IF at'[O] = "made" /\ row'[O].own = "made" /\ row[O].own # "made" THEN mine \cup {O}
         ELSE mine \ {n \in {O, N} : at'[n] # (IF n = O THEN "made" ELSE "oth")}

Gone == stops > 0 /\ pc = "idle"
Way == IF Back THEN "back" ELSE IF Finishes THEN "finish" ELSE "end"
Look ==
  /\ Moves /\ ~take.on /\ row[N].arr /\ (Slow \/ ~Waits)
  /\ Gone \/ (~FixPeer /\ pc \in {"move", "commit"})
  /\ take' = [on |-> TRUE, way |-> Way, there |-> There(N), new |-> row[N], old |-> row[O], known |-> Known, did |-> Done,
             note |-> at[O] = "src"]
  /\ UNCHANGED <<at, row, held, pc, full, stops, users, touched, set, before, lost, did, mine, ask, making>>
Settle ==
  /\ take.on
  /\ take' = [on |-> FALSE]
  /\ LET given == row[N] = take.new \/ ~FixGiven
         same == row[O] = take.old \/ ~FixSame
         was == take.new
     IN IF full THEN /\ held' = (IF take.known # "none" /\ row[N] = take.new THEN take.known ELSE held)
                     /\ UNCHANGED <<row, did>>
        ELSE IF ~given \/ (take.way = "finish" /\ ~same) THEN UNCHANGED <<row, held, did>>
        ELSE /\ did' = did \cup take.did \cup {"taken"} /\ held' = "none"
             /\ row' = CASE take.way = "back" ->
                              [row EXCEPT ![N] = IF take.there \/ Over = "link"
                                                 THEN [row[N] EXCEPT !.own = was.was, !.arr = FALSE, !.was = "open", !.told = FALSE]
                                                 ELSE None]
                         [] take.way = "finish" -> [row EXCEPT ![N] = [take.old EXCEPT !.own = "src"], ![O] = Mark]
                         [] take.way = "end" -> [row EXCEPT ![N] = Ended(row[N].own)]
  /\ UNCHANGED <<at, pc, full, stops, users, touched, set, before, lost, mine, ask, making>>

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
          /\ row' = IF FixHand THEN [row EXCEPT ![N] = [Handed(FALSE) EXCEPT !.arr = FALSE]] ELSE row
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
          /\ UNCHANGED <<full, stops, users, touched, set, lost, did, take, mine, ask, making>>

Natives == /\ \/ /\ \/ /\ \/ Hand \/ Move \/ MoveFail \/ Undo \/ Commit \/ Beside \/ Refused \/ BackFail
                          \/ (Moves /\ (Unmake \/ Remove \/ Write)) \/ Shared \/ Fill \/ Room
                       /\ UNCHANGED making
                    \/ (Moves /\ (Make \/ Stamp)) \/ Boot
                 /\ mine' = Began /\ UNCHANGED <<take, ask>>
              \/ (Moves /\ (Ask \/ Chmod)) /\ mine' = Began /\ UNCHANGED <<take, making>>
              \/ (Moves /\ Replace) \/ Look \/ Settle
           /\ UNCHANGED <<j, hidden>>
TakesBack == /\ row[N].arr /\ ~row'[N].arr
             /\ \/ pc = "boot" /\ at[O] = "src"
                \/ take.on /\ ~take'.on /\ take.way = "back" /\ take.note
Notes == due' = (IF TakesBack THEN [on |-> TRUE, tells |-> row[N].told \/ Over # "file"] ELSE due)
Next == (Natives /\ UNCHANGED late /\ Notes) \/ (Copies /\ UNCHANGED <<late, due>>)
          \/ Land \/ LookAgain \/ (Stop /\ UNCHANGED due)

Spec == Init /\ [][Next]_vars

View(n) == IF n = N /\ held # "none" THEN held ELSE row[n].own
Unseen == /\ Slow /\ at[N] = "src"
          /\ due.on \/ "missed" \in did \/ (row[N].arr /\ held # "none")
Private == pc \notin {"start", "boot"} =>
             \A n \in {O, N} : at[n] \in {"src", "tgt"} /\ ~(n = O /\ hidden)
                                => View(n) \in {at[n], "both", "usr"} \/ (n = N /\ Unseen)
AsBefore == /\ at[O] = "src" /\ row[O] = Source
            /\ at[N] = (IF Over = "file" THEN "tgt" ELSE "none")
            /\ row[N] = (IF Over = "none" THEN None ELSE Target)
Renamed == at[N] = "src" /\ row[N] = Source /\ at[O] = "none"
Settled == (pc = "idle" /\ ~row[N].arr /\ j = "none" /\ ~touched /\ ~late /\ ~due.on)
             => AsBefore \/ Renamed
Kept == set => View(N) = "usr"
Whole == ~lost /\ (at[N] \notin {"gone", "oth"} => \E n \in {O, N} : at[n] = "src")
Numbers == row[N].num # "made"
Theirs == "theirs" \notin did
Others == /\ (O \in mine /\ at[O] = "made") => row[O].own = "made"
          /\ (N \in mine /\ at[N] = "oth") => row[N].own = "oth"
NotBeside == ~(pc = "idle" /\ "beside" \in did /\ row[N].num = "fresh" /\ O \in mine)
NotTaken == ~({"taken", "finished"} \subseteq did)
NotFinished == "finished" \notin did
NotRestored == "restored" \notin did
NotBack == ~(pc = "idle" /\ "back" \in did)
NotAgain == "again" \notin did
NotReplayed == ~(Again /\ pc = "ccommit")
====
