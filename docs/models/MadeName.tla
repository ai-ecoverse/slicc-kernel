---- MODULE MadeName ----
(* A file or folder that one tab renames to a new name keeps its record in the metadata, with its
   owner, mode and number, when other tabs make a folder or an exclusive file at that name
   meanwhile, and what is made has its maker's. Two makers of one name agree on who made it.

   Tab A renames "old" to N, if Renames. The Makers, tabs B and C, make N: those in Deep by mkdir -p,
   the others by mkdir or an exclusive create. at is what is at N: nothing, the renamed file ("src"),
   or what a maker made ("made", by whom: by). row is the record at N:
     none, or a mark   nobody's. A mark is what Clear leaves (newRecord), one per maker.
     left              that of a file or folder that went away around the kernel (Left).
     arr               that of the renamed file, on its way (arriving): it isn't there yet, or not stored.
     src, B, C         that of the renamed file, or of what this maker made.

   Hand     handFile(): A writes arr before the file moves, and remembers the row before.
   Move     the native move, which replaces a file or an empty folder at N. MoveFail: it is refused.
   Undo     then the row is as before, unless it isn't arr any more (retract).
   Commit   moveRecord(): the row is that of the renamed file.
   Stop     A's tab ends anywhere in between.
   First    mkdir -p is done if there is a folder at N (isFolder).
   Lock     the create lock (locked). mkdir -p takes it too, if it is in Locks.
   Look     checkCreation(), makeFolder(): if there is something at N, it is taken. On a root with an
            exclusive create (Claims), mkdir makes N in this step (claimNew); mkdir -p never does.
   Read     prepareCreation() reads the row. With FixWait, it waits while the row is arr (arrivedAt),
            and if A's tab has ended, Settle does what a start does (takeOver, finishArrival).
   Check    if the row is one of a file, it looks whether N is there (handleExists), or no longer what
            it made (stillClaimed): then N is taken (FixThere).
   Clear    else it is left over, and becomes a mark, but only if it still is the row that was read
            (cleared, FixSame). Else N is taken.
   Create   without a claim: it makes N. If the renamed file is there by now, a folder can't be made
            (taken), but a file is opened as if it were its own; so is a folder that is there.
   Stamp    it writes its own record, but leaves arr, src and another maker's alone (landed, FixLeave):
            it waits for arr as in Read (stampMade), and N is taken else. It also leaves the mark of
            another maker alone if the row had a number, and is done.
   Refuse   N is taken: mkdir answers EEXIST, and what it claimed goes again (discardEmptyClaim).
            mkdir -p asks again.
   Again    mkdir -p is done if there is a folder now. If there is nothing, it starts again if it is in
            Agains, else it answers EEXIST.
   GiveUp   it waits a while for arr and then answers EBUSY.

   Kept: while the renamed file is at N, the row is its own. Own: what mkdir made has its record. One:
   not both of two mkdir made it. Never: a mkdir -p in Strict never answers EEXIST. There: what
   mkdir -p made stays.

   Left out: a file with the owner and mode that a new file at N has without a record: its rename has
   no step Hand, and for a moment it has the maker's record, until Commit; what happens at "old"
   (FileRights); numbers (InodeNumbers); opens that may create their file (OpenCreate); a Stamp that the
   store refuses, after which what was made goes again under the same lock (NewRecord). On a root with
   an exclusive create, mkdir -p is also done when it finds what mkdir has only claimed; if that one is
   then refused because of a rename, the folder goes again, as if it had been removed. mkdir -p gives up after MAKE_TRIES starts, which takes as many other makers. A maker in Deep that is neither in
   Locks nor in Agains is an older kernel's: next to it, Own doesn't hold for mkdir.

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
     src/fs/opfs.ts OpfsFs.createDirectory 57d6587c
     src/fs/opfs.ts OpfsFs.createExclusive 19b67ce0
     src/fs/opfs.ts OpfsFs.mkdir b8625034
     src/fs/opfs.ts OpfsFs.makeFolder a380a88d
     src/fs/opfs.ts OpfsFs.isFolder 752bea98
     src/fs/opfs.ts OpfsFs.createInParent 965ae89d
     src/fs/opfs.ts OpfsFs.locked 7a0d5309
     src/fs/opfs.ts OpfsFs.handFile dfe31ab7
     src/fs/opfs.ts OpfsFs.takeOver c6378076
*)

CONSTANTS Makers, Deep, Locks, Agains, Strict, Renames, Left, Claims, FixWait, FixThere, FixSame, FixLeave

VARIABLES at, by, row, before, a, gone, pc, seen, lock
vars == <<at, by, row, before, a, gone, pc, seen, lock>>

Plain == Makers \ Deep
Mark(m) == IF m = "B" THEN "markB" ELSE "markC"
Marks == {"markB", "markC"}
Rows == {"none", "left", "arr", "src", "B", "C"} \cup Marks
Ended == {"made", "there", "taken", "eexist", "busy"}

TypeOK ==
  /\ at \in {"none", "src", "made"} /\ by \in {"none", "B", "C"} /\ lock \in {"none", "B", "C"}
  /\ row \in Rows /\ before \in Rows /\ seen \in [Makers -> Rows]
  /\ a \in {"hand", "move", "undo", "commit", "done", "refused"}
  /\ gone \in BOOLEAN
  /\ pc \in [Makers -> {"first", "lock", "look", "read", "check", "clear", "create", "stamp", "again"} \cup Ended]

Init ==
  /\ at = "none" /\ by = "none" /\ row = (IF Left THEN "left" ELSE "none") /\ before = "none"
  /\ a = (IF Renames THEN "hand" ELSE "done") /\ gone = FALSE /\ lock = "none"
  /\ pc = [m \in Makers |-> IF m \in Deep THEN "first" ELSE "lock"]
  /\ seen = [m \in Makers |-> "none"]

Hand == /\ ~gone /\ a = "hand" /\ a' = "move" /\ before' = row /\ row' = "arr"
        /\ UNCHANGED <<at, by, gone, pc, seen, lock>>
Move == /\ ~gone /\ a = "move" /\ a' = "commit" /\ at' = "src" /\ by' = "none"
        /\ UNCHANGED <<row, before, gone, pc, seen, lock>>
MoveFail == /\ ~gone /\ a = "move" /\ a' = "undo"
            /\ UNCHANGED <<at, by, row, before, gone, pc, seen, lock>>
Undo == /\ ~gone /\ a = "undo" /\ a' = "refused" /\ row' = (IF row = "arr" THEN before ELSE row)
        /\ UNCHANGED <<at, by, before, gone, pc, seen, lock>>
Commit == /\ ~gone /\ a = "commit" /\ a' = "done" /\ row' = "src"
          /\ UNCHANGED <<at, by, before, gone, pc, seen, lock>>
Stop == /\ ~gone /\ a \in {"move", "undo", "commit"} /\ gone' = TRUE
        /\ UNCHANGED <<at, by, row, before, a, pc, seen, lock>>

Goes(m, to) == pc' = [pc EXCEPT ![m] = to]
Frees(m) == lock' = (IF lock = m THEN "none" ELSE lock)
Claimed(m) == Claims /\ m \in Plain
Refuse(m) ==
  /\ Goes(m, IF m \in Deep THEN "again" ELSE "eexist") /\ Frees(m)
  /\ IF Claimed(m) /\ at = "made" /\ by = m THEN at' = "none" /\ by' = "none" ELSE UNCHANGED <<at, by>>

Waits(m) == row = "arr" /\ (pc[m] = "stamp" \/ (pc[m] = "read" /\ FixWait))
Settle == /\ gone /\ \E m \in Makers : Waits(m)
          /\ row' = (IF at = "src" THEN "src" ELSE before)
          /\ UNCHANGED <<at, by, before, a, gone, pc, seen, lock>>
GiveUp(m) == /\ Waits(m) /\ ~gone /\ Goes(m, "busy") /\ Frees(m)
             /\ UNCHANGED <<at, by, row, before, a, gone, seen>>

Found == CASE at = "made" -> "there" [] at = "src" -> "taken" [] OTHER -> "none"
First(m) == /\ pc[m] = "first" /\ Goes(m, IF Found = "none" THEN "lock" ELSE Found)
            /\ UNCHANGED <<at, by, row, before, a, gone, seen, lock>>
Lock(m) == /\ pc[m] = "lock"
           /\ IF m \in Plain \cup Locks THEN lock = "none" /\ lock' = m /\ Goes(m, "look")
              ELSE Goes(m, "read") /\ UNCHANGED lock
           /\ UNCHANGED <<at, by, row, before, a, gone, seen>>
Look(m) == /\ pc[m] = "look"
           /\ IF at # "none" THEN Refuse(m)
              ELSE /\ Goes(m, "read") /\ UNCHANGED lock
                   /\ IF Claimed(m) THEN at' = "made" /\ by' = m ELSE UNCHANGED <<at, by>>
           /\ UNCHANGED <<row, before, a, gone, seen>>
Makes(m) == IF Claimed(m) THEN "stamp" ELSE "create"
Read(m) == /\ pc[m] = "read" /\ ~(FixWait /\ row = "arr") /\ seen' = [seen EXCEPT ![m] = row]
           /\ \/ row \in {"none"} \cup Marks /\ Goes(m, Makes(m))
              \/ row # "none" /\ Goes(m, "check")
           /\ UNCHANGED <<at, by, row, before, a, gone, lock>>
Check(m) == /\ pc[m] = "check"
            /\ IF FixThere /\ (IF Claimed(m) THEN at # "made" \/ by # m ELSE at # "none") THEN Refuse(m)
               ELSE Goes(m, "clear") /\ UNCHANGED <<at, by, lock>>
            /\ UNCHANGED <<row, before, a, gone, seen>>
Clear(m) == /\ pc[m] = "clear"
            /\ IF FixSame /\ row # seen[m] THEN Refuse(m) /\ UNCHANGED row
               ELSE Goes(m, Makes(m)) /\ row' = Mark(m) /\ UNCHANGED <<at, by, lock>>
            /\ UNCHANGED <<before, a, gone, seen>>
Create(m) == /\ pc[m] = "create"
             /\ IF at = "none" THEN at' = "made" /\ by' = m /\ Goes(m, "stamp") /\ UNCHANGED lock
                ELSE \/ Goes(m, "stamp") /\ UNCHANGED <<at, by, lock>>
                     \/ at = "src" /\ Refuse(m)
             /\ UNCHANGED <<row, before, a, gone, seen>>
Stamp(m) == /\ pc[m] = "stamp"
            /\ IF FixLeave /\ row \in {"src"} \cup (Makers \ {m}) THEN Refuse(m) /\ UNCHANGED row
               ELSE /\ FixLeave => row # "arr"
                    /\ \/ row' = m
                       \/ row \in Marks \ {Mark(m)} /\ UNCHANGED row
                    /\ Goes(m, "made") /\ Frees(m) /\ UNCHANGED <<at, by>>
            /\ UNCHANGED <<before, a, gone, seen>>
Again(m) == /\ pc[m] = "again"
            /\ Goes(m, IF Found # "none" THEN Found ELSE IF m \in Agains THEN "lock" ELSE "eexist")
            /\ UNCHANGED <<at, by, row, before, a, gone, seen, lock>>

Next == \/ Hand \/ Move \/ MoveFail \/ Undo \/ Commit \/ Stop \/ Settle
        \/ \E m \in Makers : \/ First(m) \/ Lock(m) \/ Look(m) \/ Read(m) \/ Check(m) \/ Clear(m)
                             \/ Create(m) \/ Stamp(m) \/ Again(m) \/ GiveUp(m)
Spec == Init /\ [][Next]_vars

Kept == at = "src" => row \in {"arr", "src"}
Own == \A m \in Plain : pc[m] = "made" /\ at = "made" /\ row # "arr" => row = m
One == \A m, n \in Plain : m # n => ~(pc[m] = "made" /\ pc[n] = "made")
Never == \A m \in Strict : pc[m] # "eexist"
There == \A m \in Deep : pc[m] = "made" => at # "none"
NeverSettled == ~(gone /\ row = "src" /\ \E m \in Makers : pc[m] = "stamp")
NeverAgain == \A m \in Deep : ~(pc[m] = "again" /\ at = "none")
====
