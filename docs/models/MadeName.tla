---- MODULE MadeName ----
(* A file or folder that one tab renames to a new name keeps its record in the metadata, with its
   owner, mode and number, when another tab makes a folder or an exclusive file at that name
   meanwhile, and what is made has its own.

   Tab A renames "old" to N. Tab B makes N. at is what is at N: nothing, the renamed file ("src"),
   or what B made ("new"). row is the record at N:
     none, or mark   nobody's: B may stamp it. mark is what Clear leaves (newRecord).
     left            that of a file that went away around the kernel (Left).
     arr             that of the renamed file, on its way (arriving): it isn't there yet, or not stored.
     src, new        that of the renamed file, or of what B made.

   Hand     handFile(): A writes arr before the file moves, and remembers the row before.
   Move     the native move, which replaces a file or an empty folder at N. MoveFail: it is refused.
   Undo     then the row is as before, unless it isn't arr any more (retract).
   Commit   moveRecord(): the row is that of the renamed file.
   Stop     A's tab ends anywhere in between.
   Look     checkCreation(): if there is something at N, B answers EEXIST. On a root with an exclusive
            create (Claims), B makes N in this step (claimNew); mkdir -p never does.
   Read     prepareCreation() reads the row. With FixWait, it waits while the row is arr (arrivedAt),
            and if A's tab has ended, Settle does what a start does (takeOver, finishArrival).
   There    if the row is one of a file, B looks whether N is there (handleExists), or no longer what
            it made (stillClaimed): then EEXIST (FixThere).
   Clear    else it is left over, and becomes a mark, but only if it still is the row that was read
            (cleared, FixSame). Else EEXIST.
   Create   without Claims: B makes N. If the renamed file is there by now, a folder can't be made
            (EEXIST), but a file is opened as if it were B's own.
   Stamp    B writes its own record, but leaves arr and src alone (landed, FixLeave): it waits for arr as
            in Read (stampMade), and answers EEXIST for src.
   GiveUp   B waits a while for arr and then answers EBUSY.

   Kept: while the renamed file is at N, the row is its own. Own: what B made has B's record.

   Left out: a file with the owner and mode that a new file at N has without a record: its rename has
   no step Hand, and for a moment it has B's record, until Commit; what happens at "old" (FileRights);
   numbers (InodeNumbers); opens that may create their file (OpenCreate); older kernels, which don't
   wait. Two tabs that both make N take the create lock.

   Code (compared with this model; `npm run models -- --stamp MadeName` after comparing again):
     src/fs/opfs.ts landed f5171c13
     src/fs/opfs.ts startedWith 132c1cbf
     src/fs/opfs.ts OpfsFs.prepareCreation d23f17ac
     src/fs/opfs.ts OpfsFs.arrivedAt abd46a41
     src/fs/opfs.ts OpfsFs.stampMade 8385afbd
     src/fs/opfs.ts OpfsFs.stampRow ee599536
     src/fs/opfs.ts OpfsFs.cleared a43a4b40
     src/fs/opfs.ts OpfsFs.childIdentity b360b55c
     src/fs/opfs.ts OpfsFs.stillClaimed 745f5507
     src/fs/opfs.ts OpfsFs.creating ce116925
     src/fs/opfs.ts OpfsFs.createDirectory 64c898df
     src/fs/opfs.ts OpfsFs.createExclusive 93a4bfda
     src/fs/opfs.ts OpfsFs.mkdir f6b70e51
     src/fs/opfs.ts OpfsFs.handFile dfe31ab7
     src/fs/opfs.ts OpfsFs.takeOver a38f10a7
*)

CONSTANTS Left, Claims, FixWait, FixThere, FixSame, FixLeave

VARIABLES at, row, before, a, gone, b, seen
vars == <<at, row, before, a, gone, b, seen>>

TypeOK ==
  /\ at \in {"none", "src", "new"}
  /\ {row, before, seen} \subseteq {"none", "left", "mark", "arr", "src", "new"}
  /\ a \in {"hand", "move", "undo", "commit", "done", "refused"}
  /\ gone \in BOOLEAN
  /\ b \in {"look", "read", "there", "clear", "create", "stamp", "made", "taken"}

Init ==
  /\ at = "none" /\ row = (IF Left THEN "left" ELSE "none") /\ before = "none"
  /\ a = "hand" /\ gone = FALSE /\ b = "look" /\ seen = "none"

Hand == /\ ~gone /\ a = "hand" /\ a' = "move" /\ before' = row /\ row' = "arr"
        /\ UNCHANGED <<at, gone, b, seen>>
Move == /\ ~gone /\ a = "move" /\ a' = "commit" /\ at' = "src"
        /\ UNCHANGED <<row, before, gone, b, seen>>
MoveFail == /\ ~gone /\ a = "move" /\ a' = "undo"
            /\ UNCHANGED <<at, row, before, gone, b, seen>>
Undo == /\ ~gone /\ a = "undo" /\ a' = "refused" /\ row' = (IF row = "arr" THEN before ELSE row)
        /\ UNCHANGED <<at, before, gone, b, seen>>
Commit == /\ ~gone /\ a = "commit" /\ a' = "done" /\ row' = "src"
          /\ UNCHANGED <<at, before, gone, b, seen>>
Stop == /\ ~gone /\ a \in {"move", "undo", "commit"} /\ gone' = TRUE
        /\ UNCHANGED <<at, row, before, a, b, seen>>

Waits == row = "arr" /\ (b = "stamp" \/ (b = "read" /\ FixWait))
Settle == /\ Waits /\ gone /\ row' = (IF at = "src" THEN "src" ELSE before)
          /\ UNCHANGED <<at, before, a, gone, b, seen>>
GiveUp == /\ Waits /\ ~gone /\ b' = "taken"
          /\ UNCHANGED <<at, row, before, a, gone, seen>>

Look == /\ b = "look"
        /\ IF at # "none" THEN b' = "taken" /\ UNCHANGED at
           ELSE b' = "read" /\ at' = (IF Claims THEN "new" ELSE at)
        /\ UNCHANGED <<row, before, a, gone, seen>>
Next2 == IF Claims THEN "stamp" ELSE "create"
Read == /\ b = "read" /\ ~(FixWait /\ row = "arr") /\ seen' = row
        /\ b' = (IF row \in {"none", "mark"} THEN Next2 ELSE "there")
        /\ UNCHANGED <<at, row, before, a, gone>>
There == /\ b = "there"
         /\ b' = (IF FixThere /\ at # (IF Claims THEN "new" ELSE "none") THEN "taken" ELSE "clear")
         /\ UNCHANGED <<at, row, before, a, gone, seen>>
Clear == /\ b = "clear"
         /\ IF FixSame /\ row # seen THEN b' = "taken" /\ UNCHANGED row
            ELSE b' = Next2 /\ row' = "mark"
         /\ UNCHANGED <<at, before, a, gone, seen>>
Create == /\ b = "create"
          /\ IF at = "none" THEN at' = "new" /\ b' = "stamp"
             ELSE b' \in {"stamp", "taken"} /\ UNCHANGED at
          /\ UNCHANGED <<row, before, a, gone, seen>>
Stamp == /\ b = "stamp"
         /\ IF ~FixLeave THEN b' = "made" /\ row' = "new"
            ELSE /\ row # "arr"
                 /\ IF row = "src" THEN b' = "taken" /\ UNCHANGED row
                    ELSE b' = "made" /\ row' = "new"
         /\ UNCHANGED <<at, before, a, gone, seen>>

Next == \/ Hand \/ Move \/ MoveFail \/ Undo \/ Commit \/ Stop
        \/ Look \/ Read \/ There \/ Clear \/ Create \/ Stamp \/ Settle \/ GiveUp
Spec == Init /\ [][Next]_vars

Kept == at = "src" => row \in {"arr", "src"}
Own == b = "made" /\ at = "new" /\ row # "arr" => row = "new"
NeverSettled == ~(gone /\ row = "src" /\ b = "stamp")
====
