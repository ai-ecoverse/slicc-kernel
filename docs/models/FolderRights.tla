---- MODULE FolderRights ----
(* A folder that is renamed never shows its files to others, under the new name (#2928) or
   the old one (#2955), whatever the metadata store refuses, wherever the kernel stops, and after the
   next start. No start deletes a file of it, or one that a program has put in its way (#2970).

   The folder "old" (O) has the files Files, an owner and mode ("src") that only its row in the
   metadata knows, and links, which are rows too. It is renamed to "new" (N), where with Existing
   there is an empty folder of another user ("tgt"). A folder without rights in a row belongs to
   root and is readable by all. "side" (S) is the folder .new.<uuid> or .slicc-empty-<uuid>.

   Mode    "direct": into N itself (OpfsFs.privateCopied, and moveTo when nothing is at N).
           "staged": over an empty folder on a root shared by tabs (moveTo with swap): into S, then
           the rows go from O to N (Commit), then the files from S to N.
           "swap": over an empty folder, by native moves (swapNative): the empty folder goes to S,
           then O to N in one step.
           "native": to a free name, by one native move (handFolder). There is no journal.
   Moves   the files move one by one, as in Chrome; else they are copied and O keeps its own.

   A row: here, vac (a mark where nothing is, or nothing is known yet), own (its rights), num (whose
   inode number it has), links, com (the mark of a copy that is committed, with its manifest).
     Intend   the journal, j1 for O and, staged, j2 from S to N, which is written first (Intend2,
              FixPair): alone it moves nothing, as there is no S. j1 alone would move O to S for good.
              j2 says that a folder at N is to be replaced (rep) and which name O had (home).
     Hand     handRights(): the rights of O, before the first file is there. FixHand. In S the row
              is a mark (FixStaged), so that an older kernel that replays j2 doesn't take it for
              O's own row (FolderRightsOlder: such a kernel has neither FixNumber nor FixMissing).
              The rows are extra until Commit replaces them, so the store may have no room for them
              though the rename fits. Then N gets one row (topAlone), "closed" if something below needs
              it: to others, or to everybody but root when someone else than the owner has files below
              (severalOwners, FixSeveral). Without that the row is "open": the owner of the folder gets
              in, and the files below have no rights of their own (#2960). S is extra to the end: if
              not even one row fits there, but the store still writes, the rights are held in memory
              (held, KeptRights).
     CommitHeld  the row at S takes the room that Commit needs: its rights go to memory, and Commit
              is tried again. If that is refused too, the row is written again if it fits.
     Copy     one file. CopyFail: no room for its bytes. Back*: the files go back (rollBack, the
              catch of privateCopied, reset in swapNative), takeBack() gives N the rights it had
              (FixBack), the journal is retired. A refusal there leaves the journal.
     Drop     the empty folder at N is removed, and j2 no longer says rep. Commit: meta.move. A refusal here is #2928. The mark
              it leaves at O has rights (Left, FixLeft; Copies.mark, leftRights): those of O, or
              "closed" to others, or to everybody but root when someone else has files below.
     Release  the journal says that only cleaning is left and the source is hidden (hidden); then
              Clean removes it, and then the rights of its mark. A refusal of Release is #2955: O is
              seen until the next start. The mark of S keeps the rights until then (FixMark).
     Aside, Place, Commit, Clean: the steps of "swap".
     Tight    the store may refuse a row more though it still writes, as one with a limit does.
     Fill     from now on the store refuses every write, until there is Room again.
     Chmod    once N has O's row, its owner changes the mode ("usr").
     Stop     the kernel ends at any step: hidden is forgotten. Boot: finishRenames() replays j1,
              then j2 (resumeCopiedTree, resumeCoordinatedCopy, finishPrivateSwap). A replay that
              fails is deferred and hides its source (deferReplay); j2 waits for j1.
              The replay hands the rights over too, but not to a row that already has O's number
              (FixPlaced). A replay of "swap" that finds O still there puts the empty folder back,
              and its rights, which the journal keeps (FixReplaced), also from "closed" (FixClosed).
              Before a record is replayed, or waits, the rights that the store lacks for its folder at
              S or N are held in memory (holdMissing, FixMissing), also those that an "open" row lacks
              (leavesOpen, FixOpen).
     below    N or S, if its row is "closed" since there was no room for the rows of what is below: the
              rights of those are held in memory too (holdBelow, holdSent, FixBelow), after a start and
              after a rename or a try that failed (holdLeft), until the rows have moved. So the files
              keep their rights also when the owner opens the folder before that.
     Failed   a rename or a try ends with an error. If O's row has moved by then (com), only cleaning is
              left, and O is hidden as after a Release (rowsMoved, holdReplay, FixHide).
     Upgrade  for so many stops the kernel is an older one: it writes "open" rows, moves the rows last
              and replaces what is at N if j2 says rep. With 2 its start is stopped too, maybe with
              files at N already. Then this kernel starts. UnSwap knows "open" rows (olderTopAlone).
     Hand2    a replay of j2 while S is there. N is O's folder only if its row has O's number: the
              rows move there before the first file (FixFirst), as they do in Commit. Any other folder
              at N is removed if it is empty (FixPlace; without that, whatever is in it, if j2 says
              rep). If a program has put something in it since, S goes back to O (Taken, goal,
              FixHome), or waits if O is taken too. A record of an older kernel has no home: what is
              at N then are the files that its start has moved there, and S is merged into them.
              S gets a mark without a number, which the next replay doesn't take for another rename.
              If its row is gone, N gets rights (Hand) and the number.
     Put      a program puts a file in the folder at N, or makes one there ("theirs"; "ours" if it is
              O's by then), while the journal waits, in the kernel whose rename failed or after a
              start. PutOld: it makes a folder at O ("tenant"). Not a name that the rename still
              needs (Needed, awaitedBy, FixAwait; it gets ENOSPC if the last try found no room, else
              EBUSY: refusal). That is a name whose rows have O's number, since making it
              would drop them, the links with them (#2984), and one that the next replay takes for
              the folder it renames: O while j1 is not committed, and N if there is no S.
     RmOld    a program removes O, or moves it or another folder there. Not while S or N still needs O's
              rows (neededBy, FixNeeded): it is refused as above, so there is no such step.
     Retry    the same kernel replays again: when a write meets one of these names (clearWay, which
              comes before the write), or, a few seconds after the last try, when a program looks at one
              of them (look: tryAgain, finishLeft, finishAgain). Such a try takes the locks and waits for the writes that a rename does, and
              one that fails hides nothing more. What it holds in memory for S isn't O's row: the rows
              don't move again once N has O's number (FixNumber).

   The steps of "native" (#2976):
     NHand    as Hand, and N's row also says that the folder comes from O, with O's number and how many
              rows are stored for it (sent, sentFolder, FixSent). It is the same row, not one more.
     NMove    the native move, or it fails (TakeBack). NCommit: meta.move. If the store refuses that, the
              folder moves back (NBack, moveBack), and N's row is taken back; or it can't, and waits at N.
     NChmod   while it waits, root gives N a mode or owner, which ends sent (arrived, FixChosen).
     NInside  somebody makes a file in it that has a row. NMake: another folder takes the name O, and may
              be removed again. The kernel that knows that N waits refuses that (EBUSY, sentFrom), but
              another tab doesn't. The rows of the folder at O are gone then, or, if nothing was stored for it,
              can't be told from those of the new one (like). NAgain: N is renamed again, which would
              drop sent, so it is EBUSY (FixBusy).
     NBoot    the start finishes what sent says (finishFolder): O's rows move to N, as in NCommit. Not
              if some of them are gone (FixWhole, sentWhole), if somebody has made something at N
              (FixInside, untouched) or if there is something at O (FixTaken): then N stays as it is, for
              good. A start that is refused leaves the rows at O, though nothing is there (FixWaits). So
              does one with other tabs, and no tab that looks at N finishes it, as one does for a file
              (takeOver, FileRights): sent names no tab. An older kernel's start (saved = "older") removes
              O's rows or some of them.
   Returned: if none of that has come between, the folder is as before or renamed, once no row has sent.
   Chosen: no start undoes the mode or owner that root gave it.

   Private: while calls are served, a folder at N or S that has files and isn't hidden has the rights
   of O, is closed, or has those its owner gave it since. So has O once its row has moved, while the
   files that were copied are still there. With Upgrade this is so from the first start on.
   Settled: with an empty journal either O is as it was, and so is the empty folder, or what a program
   has made of it, or N has all files, the links, O's number and the rights, and O and S are gone.
   Kept: every file is under O, S or N, and so are the program's. Its folder is never taken for O's.
   Below: between two calls O isn't seen once its row has moved, and what the rows lack for the files
   below N is held in memory.
   Named: while S has files the journal has j2, which says that it is S. A kernel refuses S to every
   program by that, whatever its rows say (temporary, stagedFolder; #2971). So Private matters at S
   only for an older kernel in another tab, which doesn't.

   Left out: that files and folders below the folder get their rows one by one, in a store that takes
   only one at a time, before the folder's own (giveRights), and that a folder which is renamed again
   first stores what is held for it (storeHeld); a single file (FileRights); for
   "native", a folder above that is renamed while N waits (EBUSY too, handRights), and another tab that makes
   something at O between NMove and NCommit: the rows at O are then the new one's, and N keeps the rights
   that NHand gave it (moveRecord, moveBeside, as for a file in FileRights). The
   quota's "unmoved" (UserQuota), listings (RenameListing), cleaning (RenameJournal), records of older
   kernels but for Upgrade, an older kernel's stop between its two records and its second replay
   (Retries; both lose what this one keeps, so FolderRightsOlder has one start of it), tabs with an
   older kernel while the rights are only held in memory (they see a folder at S that anyone may read
   until they take up the rename themselves) or when they make a name that is needed, and mv's second
   try into N: it is a Retry (leftMove), and refuseUnfinished() stops it while the journal has the first. Also a program that
   writes a file at N which S still has, which the replay copies over (#2424); and that reconcile()
   keeps the rows of a rename that waits, or waits for another (deferred).

   Bounds: two files, Stops stops, one Chmod, one Put, one PutOld. The guards of "native" are TRUE but
   where a configuration replaces them by Off.

   Code (compared with this model; `npm run models -- --stamp FolderRights` after comparing again):
     src/fs/handed-rights.ts handedRights 1152e846
     src/fs/handed-rights.ts handOver cd1f0080
     src/fs/handed-rights.ts topAlone 82df0433
     src/fs/handed-rights.ts covered 3b441f45
     src/fs/handed-rights.ts leftRights 88bdff0b
     src/fs/handed-rights.ts takeBack d1bca5e0
     src/fs/handed-rights.ts sentFolder 31c62c46
     src/fs/handed-rights.ts sentWhole 9753ce0f
     src/fs/handed-rights.ts untouched 2c697c92
     src/fs/handed-rights.ts arrived 70c0acf7
     src/fs/handed-rights.ts withRights 54126db9
     src/fs/opfs.ts stagedFolder a5654b4c
     src/fs/opfs.ts takesWhatIsAt cd2daff5
     src/fs/opfs.ts OpfsFs.temporary f97220e8
     src/fs/opfs.ts OpfsFs.awaitedBy 2d18deb8
     src/fs/opfs.ts OpfsFs.clearWay 623774ee
     src/fs/opfs.ts OpfsFs.inTheWay 501cac84
     src/fs/opfs.ts OpfsFs.neededBy 93dc2d6d
     src/fs/opfs.ts OpfsFs.sentFrom a071e7df
     src/fs/opfs.ts OpfsFs.tryAgain c38796a3
     src/fs/opfs.ts OpfsFs.finishLeft 508e0265
     src/fs/opfs.ts OpfsFs.finishAgain fb79b3fc
     src/fs/opfs.ts OpfsFs.movedAgain 01ddb537
     src/fs/opfs.ts OpfsFs.replayIntent 08f4e80b
     src/fs/opfs.ts OpfsFs.placeFor 6cd157fe
     src/fs/opfs.ts OpfsFs.rowsFirst cc00d673
     src/fs/opfs.ts OpfsFs.moveTo d0aa207d
     src/fs/opfs.ts OpfsFs.handRights f3e23d23
     src/fs/opfs.ts OpfsFs.handFolder 4fc06158
     src/fs/opfs.ts OpfsFs.moveBack e7cfb9c8
     src/fs/opfs.ts OpfsFs.finishArrivals 6e321a3c
     src/fs/opfs.ts OpfsFs.finishArrival 48b13772
     src/fs/opfs.ts OpfsFs.finishFolder c9d74f3e
     src/fs/opfs.ts OpfsFs.reconcile e710b8b9
     src/fs/opfs.ts OpfsFs.giveRights fb1edcc1
     src/fs/opfs.ts OpfsFs.holdMissing e8178adf
     src/fs/opfs.ts OpfsFs.holdBelow 610b8bc6
     src/fs/opfs.ts OpfsFs.holdSent fd88cbe6
     src/fs/opfs.ts OpfsFs.holdLeft a8a5657a
     src/fs/opfs.ts OpfsFs.rowsMoved dd991139
     src/fs/opfs.ts OpfsFs.storeHeld 308b0b12
     src/fs/opfs.ts OpfsFs.commitHeld d15537fd
     src/fs/opfs.ts OpfsFs.returnRights bbc2d010
     src/fs/opfs.ts OpfsFs.swapNative 2c150e26
     src/fs/opfs.ts OpfsFs.privateCopy 3305e19f
     src/fs/opfs.ts OpfsFs.privateCopied 244d3a7e
     src/fs/opfs.ts OpfsFs.commitPrivateCopy 6e835c13
     src/fs/opfs.ts OpfsFs.rollBack a2ae4e33
     src/fs/opfs.ts OpfsFs.finishRename f70a382e
     src/fs/opfs.ts OpfsFs.finishPrivateSwap 177f90a2
     src/fs/opfs.ts OpfsFs.resumeCopiedTree c6b99be4
     src/fs/opfs.ts OpfsFs.resumeCoordinatedCopy d09e3be1
     src/fs/opfs.ts OpfsFs.deferReplay 63dc52ca
*)
EXTENDS Naturals

CONSTANTS Mode, Existing, Moves, Stops, FixHand, FixStaged, FixBack, FixMark, FixPlaced,
          FixReplaced, FixMissing, FixClosed, FixNumber, FixLeft, FixSeveral, FixOpen, FixPair,
          FixPlace, FixFirst, FixHome, FixAwait, Upgrade, Retries, Puts, Tight

ASSUME Mode \in {"staged", "swap"} => Existing

Off == FALSE
FixSent == TRUE
FixWaits == TRUE
FixWhole == TRUE
FixInside == TRUE
FixTaken == TRUE
FixBusy == TRUE
FixChosen == TRUE
FixHide == TRUE
FixBelow == TRUE
FixNeeded == TRUE

Files == {1, 2}
O == "old"
N == "new"
S == "side"
Names == {O, N, S}
T == IF Mode = "staged" THEN S ELSE N

None == [here |-> FALSE, vac |-> FALSE, own |-> "root", num |-> "none", links |-> FALSE, com |-> FALSE,
         sent |-> FALSE]
Real == [None EXCEPT !.here = TRUE, !.own = "src", !.num = "src", !.links = TRUE]
Empty == [Real EXCEPT !.own = "tgt", !.num = "tgt", !.links = FALSE]
Mark == [None EXCEPT !.here = TRUE, !.vac = TRUE, !.num = "fresh"]
Committed == [Mark EXCEPT !.com = TRUE]
Left == IF FixLeft THEN {[Committed EXCEPT !.own = own] : own \in {"src", "closed"}} ELSE {Committed}

VARIABLES files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr,
          rep, home, goal, guest, tenant, look, below
Older == stops < Upgrade
Given == {"src"} \cup (IF ~Tight THEN {} ELSE IF FixSeveral /\ ~Older THEN {"closed"} ELSE {"open"})
plan == <<rep, home, goal, guest, tenant, look, below>>
vars == <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, plan>>

Init ==
  /\ files = [n \in Names |-> IF n = O THEN Files ELSE {}]
  /\ dir = [n \in Names |-> n = O \/ (n = N /\ Existing)]
  /\ tgt = IF Existing THEN N ELSE "none"
  /\ row = [n \in Names |-> IF n = O THEN Real ELSE IF n = N /\ Existing THEN Empty ELSE None]
  /\ j1 = "none" /\ j2 = "none" /\ saved = "root" /\ before = None
  /\ pc = "start" /\ replay = FALSE /\ hidden = {} /\ held = {} /\ full = FALSE /\ stops = 0 /\ usr = FALSE
  /\ rep = FALSE /\ home = FALSE /\ goal = N /\ guest = "none" /\ tenant = "none" /\ look = FALSE
  /\ below = {}

From == IF pc \in {"copy2", "mark2", "release2", "clean2", "hand2"} THEN S ELSE O
View(n) == IF n \in held THEN "src" ELSE row[n].own

Lacks(n) == files[n] # {} /\ row[n].own = "closed" /\ row[n].num # "src"
Failed ==
  /\ pc' = "idle" /\ replay' = FALSE
  /\ hidden' = IF (replay /\ ~look) \/ (FixHide /\ row[From].com) THEN hidden \cup {From}
               ELSE IF look THEN hidden ELSE hidden \ {From}
  /\ below' = IF FixBelow THEN below \cup {n \in {N, S} : Lacks(n)} ELSE below
  /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, held, full, stops, usr, rep, home, goal, guest, tenant, look>>

Second == /\ j2' = "copy" /\ rep' = TRUE /\ home' = (FixHome /\ ~Older)
Intend ==
  /\ pc = "start" /\ Mode # "native"
  /\ IF full THEN /\ pc' = "idle" /\ UNCHANGED <<j1, j2, saved, rep, home>>
     ELSE /\ saved' = row[N].own
          /\ j1' = IF Mode = "staged" /\ FixPair /\ ~Older THEN "none" ELSE "copy"
          /\ IF Mode = "staged" /\ (FixPair \/ Older) THEN Second ELSE UNCHANGED <<j2, rep, home>>
          /\ pc' = IF Mode = "swap" THEN "aside" ELSE IF Mode = "staged" /\ ~Older THEN "intend2" ELSE "hand"
  /\ UNCHANGED <<files, dir, tgt, row, before, replay, hidden, held, full, stops, usr, goal, guest, tenant, look, below>>
Intend2 ==
  /\ pc = "intend2"
  /\ \/ /\ ~full /\ pc' = "hand"
        /\ IF j1 = "none" THEN j1' = "copy" /\ UNCHANGED <<j2, rep, home>> ELSE Second /\ UNCHANGED j1
     \/ /\ full \/ Tight
        /\ pc' = "idle" /\ UNCHANGED <<j1, rep, home>>
        /\ j2' = IF full THEN j2 ELSE "none"
  /\ UNCHANGED <<files, dir, tgt, row, saved, before, replay, hidden, held, full, stops, usr, goal, guest, tenant, look, below>>

Aside ==
  /\ pc = "aside"
  /\ dir' = [dir EXCEPT ![N] = FALSE, ![S] = TRUE] /\ tgt' = S
  /\ pc' = "hand"
  /\ UNCHANGED <<files, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>

Handed(n, own, vac) == [row[n] EXCEPT !.here = TRUE, !.vac = vac, !.own = own, !.com = FALSE]
Skips(n) == ~FixHand \/ (replay /\ FixPlaced /\ row[n].num = "src")
HandedOver == IF Mode = "swap" THEN "place" ELSE "copy"

Hand ==
  /\ pc = "hand"
  /\ IF Skips(T) THEN UNCHANGED <<row, before, held>>
     ELSE /\ ~full
          /\ before' = row[T]
          /\ \/ /\ \E own \in Given :
                    row' = [row EXCEPT ![T] = Handed(T, own, Mode = "staged" /\ ~replay /\ FixStaged)]
                /\ held' = held \ {T}
             \/ /\ Tight /\ Mode = "staged" /\ ~replay
                /\ held' = held \cup {T} /\ UNCHANGED row
  /\ pc' = HandedOver
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, replay, hidden, full, stops, usr, plan>>
HandFail ==
  /\ pc = "hand" /\ ~Skips(T) /\ (full \/ Tight)
  /\ IF replay THEN Failed
     ELSE /\ full \/ Mode # "staged"
          /\ before' = row[T] /\ pc' = "back"
          /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, replay, hidden, held, full, stops, usr, plan>>

CopyOne(a, b) ==
  /\ \E f \in files[a] \ files[b] :
       files' = [files EXCEPT ![b] = @ \cup {f}, ![a] = IF Moves THEN @ \ {f} ELSE @]
  /\ dir' = [dir EXCEPT ![b] = TRUE]
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, plan>>
Copied(a, b, next) ==
  /\ files[a] \subseteq files[b]
  /\ dir' = [dir EXCEPT ![b] = TRUE]
  /\ pc' = next
  /\ UNCHANGED <<files, tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>

Copy == pc = "copy" /\ (CopyOne(O, T) \/
        Copied(O, T, IF Mode = "staged" /\ ~replay THEN "drop" ELSE "commit"))
CopyFail == /\ pc = "copy" /\ files[O] \ files[T] # {} /\ ~Moves
            /\ IF replay THEN Failed
               ELSE /\ pc' = "back"
                    /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>

Back ==
  /\ pc = "back"
  /\ files' = [files EXCEPT ![O] = Files, ![T] = {}]
  /\ dir' = [n \in Names |-> n = O \/ (n = N /\ Existing)]
  /\ tgt' = IF Existing THEN N ELSE "none"
  /\ pc' = "takeback"
  /\ UNCHANGED <<row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>
TakeBack ==
  /\ pc = "takeback"
  /\ IF full THEN Failed
     ELSE /\ row' = IF FixBack THEN [row EXCEPT ![T] = before] ELSE row
          /\ held' = held \ {T}
          /\ pc' = "retire"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
Retire ==
  /\ pc = "retire"
  /\ IF full THEN Failed
     ELSE /\ j1' = "none" /\ j2' = "none" /\ pc' = "idle" /\ replay' = FALSE
          /\ UNCHANGED <<files, dir, tgt, row, saved, before, hidden, held, full, stops, usr, plan>>

Drop ==
  /\ pc = "drop"
  /\ dir' = [dir EXCEPT ![N] = FALSE] /\ tgt' = "none"
  /\ row' = IF full THEN row ELSE [row EXCEPT ![N] = Mark]
  /\ rep' = (rep /\ full)
  /\ pc' = IF full THEN "idle" ELSE "commit"
  /\ UNCHANGED <<files, j1, j2, saved, before, replay, hidden, held, full, stops, usr, home, goal, guest, tenant, look, below>>

Commit ==
  /\ pc \in {"commit", "commit2"}
  /\ IF full THEN Failed
     ELSE /\ LET to == IF replay THEN T ELSE N
             IN /\ \E left \in Left :
                     row' = IF row[O].vac THEN [row EXCEPT ![O] = left]
                            ELSE [row EXCEPT ![to] = row[O], ![O] = left]
                /\ held' = held \ {to}
          /\ pc' = "release"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
CommitHeld ==
  /\ Tight /\ pc = "commit" /\ ~full /\ ~replay /\ Mode = "staged" /\ S \notin held /\ row[S].here
  /\ row' = [row EXCEPT ![S] = None] /\ held' = held \cup {S}
  /\ pc' = "commit2"
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
Again ==
  /\ pc = "commit2" /\ ~full
  /\ \/ /\ \E own \in Given : row' = [row EXCEPT ![S] = Handed(S, own, TRUE)]
        /\ held' = held \ {S}
     \/ UNCHANGED <<row, held>>
  /\ pc' = "idle"
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
CommitRefused ==
  /\ Tight /\ pc = "commit" /\ ~full /\ (replay \/ Mode = "direct" \/ S \in held) /\ Failed

Release ==
  /\ pc = "release"
  /\ IF full THEN Failed
     ELSE /\ hidden' = hidden \cup {O} /\ j1' = "clean" /\ pc' = "clean"
          /\ UNCHANGED <<held, files, dir, tgt, row, j2, saved, before, replay, full, stops, usr, plan>>

After == IF j2 = "none" THEN "idle"
         ELSE IF ~replay THEN "copy2"
         ELSE IF j2 = "clean" THEN "clean2"
         ELSE IF row[S].com THEN "release2" ELSE "hand2"
Clean ==
  /\ pc = "clean"
  /\ files' = [files EXCEPT ![O] = {}] /\ dir' = [dir EXCEPT ![O] = FALSE]
  /\ hidden' = IF full THEN hidden \cup {O} ELSE hidden \ {O}
  /\ j1' = (IF full THEN j1 ELSE "none")
  /\ row' = IF full THEN row ELSE [row EXCEPT ![O] = Mark]
  /\ pc' = After
  /\ replay' = (replay /\ After # "idle")
  /\ tenant' = IF tenant = "theirs" THEN "gone" ELSE tenant
  /\ UNCHANGED <<held, tgt, j2, saved, before, full, stops, usr, rep, home, goal, guest, look, below>>

Occupied(n) == n \in held \/ (row[n].here /\ ~row[n].vac)
MovesRows == Occupied(S) /\ ~(FixNumber /\ row[goal].num = "src")
FromS == [row[S] EXCEPT !.here = TRUE, !.vac = FALSE, !.num = "src", !.own = View(S)]

LeftAt == [None EXCEPT !.here = TRUE, !.vac = TRUE]
HasFiles(n) == \/ files[n] # {}
               \/ n = N /\ guest \in {"theirs", "ours"}
               \/ n = O /\ tenant = "theirs"
Removes == dir[goal] /\ IF FixPlace /\ ~Older THEN ~HasFiles(goal) /\ row[goal].num # "src" ELSE rep
Taken == FixPlace /\ ~Older /\ home /\ dir[goal] /\ HasFiles(goal) /\ row[goal].num # "src"
First == FixFirst /\ ~Older /\ row[S].num = "src" /\ ~row[S].vac

Hand2 ==
  /\ pc = "hand2"
  /\ IF ~dir[S]
     THEN IF full THEN Failed
          ELSE /\ j2' = "none" /\ pc' = "idle" /\ replay' = FALSE
               /\ row' = IF MovesRows THEN [row EXCEPT ![goal] = FromS, ![S] = None]
                         ELSE [row EXCEPT ![S] = None]
               /\ held' = held \ {S}
               /\ UNCHANGED <<files, dir, tgt, j1, saved, before, hidden, full, stops, usr, plan>>
     ELSE IF Taken
     THEN IF goal = O \/ dir[O] \/ O \in hidden \/ full THEN Failed
          ELSE /\ goal' = O /\ rep' = FALSE
               /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, home, guest, tenant, look, below>>
     ELSE IF rep /\ FixPlace /\ ~Older /\ row[goal].num # "src"
     THEN IF full THEN Failed
          ELSE /\ rep' = FALSE
               /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, home, goal, guest, tenant, look, below>>
     ELSE IF Removes
     THEN /\ dir' = [dir EXCEPT ![goal] = FALSE] /\ tgt' = "none"
          /\ files' = [files EXCEPT ![goal] = {}]
          /\ guest' = IF guest \in {"theirs", "ours"} THEN "gone" ELSE guest
          /\ row' = IF full THEN row ELSE [row EXCEPT ![goal] = Mark]
          /\ UNCHANGED <<j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, rep, home, goal, tenant, look, below>>
     ELSE /\ pc' = "copy2"
          /\ IF Skips(goal) THEN UNCHANGED <<row, held>>
             ELSE /\ ~full /\ held' = held \ {goal, S}
                  /\ IF First THEN \E own \in {"src", "closed"} :
                                      row' = [row EXCEPT ![goal] = FromS, ![S] = [LeftAt EXCEPT !.own = own]]
                     ELSE \E own \in Given :
                            row' = [row EXCEPT ![goal] = [Handed(goal, own, FALSE) EXCEPT
                                      !.num = IF FixFirst /\ ~Older THEN "src" ELSE @]]
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
Hand2Fail == /\ pc = "hand2" /\ dir[S] /\ ~Removes /\ ~Taken /\ ~(rep /\ FixPlace /\ ~Older) /\ ~Skips(goal) /\ (full \/ Tight)
             /\ Failed

Copy2 == pc = "copy2" /\ (CopyOne(S, goal) \/ Copied(S, goal, "mark2"))
Copy2Fail == pc = "copy2" /\ files[S] \ files[goal] # {} /\ ~Moves /\ Failed

Mark2 ==
  /\ pc = "mark2"
  /\ IF full THEN Failed
     ELSE /\ LET marked == [Committed EXCEPT !.own = IF FixMark THEN View(S) ELSE "root"]
             IN row' = IF replay /\ MovesRows THEN [row EXCEPT ![goal] = FromS, ![S] = Committed]
                       ELSE [row EXCEPT ![S] = marked]
          /\ held' = held \ {S}
          /\ pc' = "release2"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
Release2 ==
  /\ pc = "release2"
  /\ IF full THEN Failed
     ELSE /\ hidden' = hidden \cup {S} /\ j2' = "clean" /\ pc' = "clean2"
          /\ UNCHANGED <<held, files, dir, tgt, row, j1, saved, before, replay, full, stops, usr, plan>>
Clean2 ==
  /\ pc = "clean2"
  /\ files' = [files EXCEPT ![S] = {}] /\ dir' = [dir EXCEPT ![S] = FALSE]
  /\ hidden' = IF full THEN hidden \cup {S} ELSE hidden \ {S}
  /\ j2' = (IF full THEN j2 ELSE "none")
  /\ row' = IF full THEN row ELSE [row EXCEPT ![S] = None]
  /\ pc' = "idle" /\ replay' = FALSE
  /\ UNCHANGED <<held, tgt, j1, saved, before, full, stops, usr, plan>>

Place ==
  /\ pc = "place"
  /\ files' = [files EXCEPT ![O] = {}, ![N] = Files]
  /\ dir' = [dir EXCEPT ![O] = FALSE, ![N] = TRUE]
  /\ pc' = "commitswap"
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>
PlaceFail == /\ pc = "place" /\ pc' = "back"
             /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>
CommitSwap ==
  /\ pc = "commitswap"
  /\ IF full THEN Failed
     ELSE /\ row' = [row EXCEPT ![N] = row[O], ![O] = Mark] /\ pc' = "cleanswap"
          /\ held' = held \ {N}
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr, plan>>
CleanSwap ==
  /\ pc = "cleanswap"
  /\ dir' = [dir EXCEPT ![S] = FALSE] /\ tgt' = "none"
  /\ j1' = (IF full THEN j1 ELSE "none")
  /\ pc' = "idle" /\ replay' = FALSE
  /\ UNCHANGED <<files, row, j2, saved, before, hidden, held, full, stops, usr, plan>>
UnSwap ==
  /\ pc = "unswap"
  /\ dir' = [dir EXCEPT ![S] = FALSE, ![N] = TRUE] /\ tgt' = N
  /\ IF full THEN pc' = "retire" /\ UNCHANGED row
     ELSE /\ row' = IF FixReplaced /\ (\/ row[N].own = "src" \/ (FixClosed /\ row[N].own = "closed")
                                       \/ (FixOpen /\ row[N].own = "open"))
                    THEN [row EXCEPT ![N].own = saved] ELSE row
          /\ pc' = "retire"
  /\ UNCHANGED <<files, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>

Fill == /\ ~full /\ full' = TRUE /\ pc \notin {"start"}
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, stops, usr, plan>>
Room == /\ full /\ pc = "idle" /\ full' = FALSE
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, stops, usr, plan>>
Chmod == /\ pc = "idle" /\ ~full /\ ~usr /\ row[N].num = "src" /\ ~row[N].vac
         /\ usr' = TRUE /\ row' = [row EXCEPT ![N].own = "usr"] /\ held' = held \ {N}
         /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, pc, replay, hidden, full, stops, plan>>
Stop == /\ pc # "start" /\ stops < Stops
        /\ stops' = stops + 1 /\ pc' = "boot" /\ replay' = TRUE /\ hidden' = {} /\ held' = {}
        /\ full' \in BOOLEAN /\ look' = FALSE /\ below' = {}
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, usr, rep, home, goal, guest, tenant>>
Live(n) == row[n].here /\ ~row[n].vac
Needed(n) == \/ Live(n) /\ row[n].num = "src"
             \/ n = O /\ j1 = "copy"
             \/ n = N /\ j1 = "copy" /\ Mode = "direct"
Free(n) == ~dir[n] /\ n \notin hidden /\ (FixAwait => ~Needed(n))
Guest == [None EXCEPT !.here = TRUE, !.own = "guest", !.num = "new"]
Waits == Puts /\ pc = "idle" /\ (j1 # "none" \/ j2 # "none") /\ ~Older
Put == /\ Waits /\ guest = "none"
       /\ dir[N] \/ Free(N)
       /\ guest' = IF dir[N] /\ (row[N].num = "src" \/ Mode # "staged") THEN "ours" ELSE "theirs"
       /\ dir' = [dir EXCEPT ![N] = TRUE]
       /\ row' = IF dir[N] THEN row ELSE [row EXCEPT ![N] = Guest]
       /\ UNCHANGED <<files, tgt, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, rep, home, goal, tenant, look, below>>
PutOld == /\ Waits /\ tenant = "none" /\ Free(O)
          /\ tenant' = "theirs" /\ dir' = [dir EXCEPT ![O] = TRUE] /\ row' = [row EXCEPT ![O] = Guest]
          /\ UNCHANGED <<files, tgt, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, rep, home, goal, guest, look, below>>
RmOld == /\ ~FixNeeded /\ Waits /\ tenant = "none" /\ dir[O] /\ O \notin hidden /\ dir[T] /\ j1 = "copy" /\ ~row[O].com
         /\ files' = [files EXCEPT ![O] = {}] /\ dir' = [dir EXCEPT ![O] = FALSE] /\ row' = [row EXCEPT ![O] = Mark]
         /\ UNCHANGED <<tgt, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, plan>>
Retry == /\ Retries /\ ~Older /\ pc = "idle" /\ (j1 # "none" \/ j2 # "none") /\ pc' = "boot" /\ replay' = TRUE /\ look' \in BOOLEAN
         /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, hidden, held, full, stops, usr, rep, home, goal, guest, tenant, below>>
Target(n) ==
  IF Mode = "swap" THEN n = N /\ j1 = "copy" /\ row[N].num # "src" /\ ~dir[O]
  ELSE \/ (n = T /\ j1 = "copy" /\ ~row[O].com)
       \/ (j2 = "copy" /\ row[goal].num = "src" /\ n = S)
       \/ (j2 = "copy" /\ row[goal].num # "src" /\ n = goal /\ ~home)
Boot ==
  /\ pc = "boot" /\ Mode # "native"
  /\ LET first == IF j1 = "none" THEN After
                  ELSE IF Mode = "swap"
                       THEN IF row[N].num = "src" THEN "cleanswap"
                            ELSE IF dir[O] THEN "unswap" ELSE "commitswap"
                  ELSE IF j1 = "clean" THEN "clean"
                  ELSE IF row[O].com THEN "release" ELSE "hand"
     IN pc' = first /\ replay' = (first # "idle")
  /\ held' = held \cup
       {n \in {N, S} : /\ dir[n] /\ Target(n)
                       /\ (FixMissing /\ row[n].own = "root") \/ (FixOpen /\ row[n].own = "open")}
  /\ below' = IF FixBelow THEN below \cup {n \in {N, S} : Target(n) /\ Lacks(n)} ELSE below
  /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, hidden, full, stops, usr, rep, home, goal, guest, tenant, look>>

Sent == row[N].sent
NHand ==
  /\ pc = "start"
  /\ IF full THEN pc' = "idle" /\ UNCHANGED <<row, before>>
     ELSE /\ before' = row[N] /\ pc' = "nmove"
          /\ \E own \in Given : row' = [row EXCEPT ![N] = [Handed(N, own, FALSE) EXCEPT !.sent = FixSent]]
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, replay, hidden, held, full, stops, usr, plan>>
NMove ==
  /\ pc = "nmove"
  /\ \/ /\ pc' = "ncommit"
        /\ files' = [files EXCEPT ![O] = {}, ![N] = Files]
        /\ dir' = [dir EXCEPT ![O] = FALSE, ![N] = TRUE]
     \/ pc' = "takeback" /\ UNCHANGED <<files, dir>>
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>
NCommit ==
  /\ pc = "ncommit"
  /\ IF full THEN pc' = "nback" /\ UNCHANGED row
     ELSE pc' = "idle" /\ row' = [row EXCEPT ![N] = row[O], ![O] = Mark]
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, held, full, stops, usr, plan>>
NBack ==
  /\ pc = "nback"
  /\ \/ /\ pc' = "takeback"
        /\ files' = [files EXCEPT ![O] = Files, ![N] = {}]
        /\ dir' = [dir EXCEPT ![O] = TRUE, ![N] = FALSE]
     \/ pc' = "idle" /\ UNCHANGED <<files, dir>>
  /\ below' = IF FixBelow /\ pc' = "idle" THEN {n \in {N} : Lacks(n)} ELSE below
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr, rep, home, goal, guest, tenant, look>>

Waiting == pc = "idle" /\ files[N] # {} /\ row[N].num # "src"
NChmod ==
  /\ Waiting /\ ~full /\ ~usr
  /\ usr' = TRUE /\ row' = [row EXCEPT ![N].own = "usr", ![N].sent = @ /\ ~FixChosen]
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, pc, replay, hidden, held, full, stops, plan>>
NInside ==
  /\ Waiting /\ guest = "none" /\ guest' = "inside"
  /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, rep, home, goal, tenant, look, below>>
NMake ==
  /\ Waiting /\ tenant = "none" /\ ~full
  /\ tenant' \in {"theirs", "was"}
  /\ dir' = [dir EXCEPT ![O] = tenant' = "theirs"]
  /\ IF tenant' = "was" THEN row' = [row EXCEPT ![O] = None]
     ELSE \E like \in BOOLEAN :
            row' = [row EXCEPT ![O] = IF like THEN [Guest EXCEPT !.num = "src", !.links = TRUE] ELSE Guest]
  /\ UNCHANGED <<files, tgt, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, rep, home, goal, guest, look, below>>
NAgain ==
  /\ Waiting /\ Sent /\ ~FixBusy
  /\ row' = [row EXCEPT ![N].sent = FALSE]
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr, plan>>

Lost == {[row EXCEPT ![O] = None], [row EXCEPT ![O].links = FALSE]}
Whole == row[O].num = "src" /\ row[O].links
Stays == \/ (FixWhole /\ ~Whole) \/ (FixInside /\ guest = "inside") \/ (FixTaken /\ dir[O])
Arrives == [row EXCEPT ![O] = Mark, ![N] = [Real EXCEPT !.own = IF Whole THEN "src" ELSE "open"]]
Alone == [row EXCEPT ![N].sent = FALSE, ![O] = IF dir[O] THEN @ ELSE None]
NBoot ==
  /\ pc = "boot" /\ Mode = "native" /\ pc' = "idle" /\ replay' = FALSE
  /\ \/ UNCHANGED <<row, guest, tenant, saved>>
     \/ /\ full /\ Sent /\ ~FixWaits /\ row' \in Lost /\ UNCHANGED <<guest, tenant, saved>>
     \/ /\ ~full /\ files[N] = {} /\ row' = [row EXCEPT ![N] = None] /\ UNCHANGED <<guest, tenant, saved>>
     \/ /\ ~full /\ files[N] # {} /\ row[N].num # "src" /\ (~Sent \/ Stays)
        /\ row' = Alone /\ UNCHANGED <<guest, tenant, saved>>
     \/ /\ ~full /\ files[N] # {} /\ Sent /\ ~Stays
        /\ row' = Arrives /\ saved' = "arrived"
        /\ guest' = (IF guest = "inside" THEN "gone" ELSE guest)
        /\ tenant' = (IF tenant = "theirs" THEN "gone" ELSE tenant)
     \/ /\ files[N] # {} /\ Sent /\ ~dir[O] /\ row' \in Lost /\ saved' = "older" /\ UNCHANGED <<guest, tenant>>
  /\ below' = IF FixBelow THEN {n \in {N} : Lacks(n) /\ row'[n].sent} ELSE below
  /\ UNCHANGED <<files, dir, tgt, j1, j2, before, hidden, held, full, stops, usr, rep, home, goal, look>>
Natives == Mode = "native" /\ (NHand \/ NMove \/ NCommit \/ NBack \/ NChmod \/ NInside \/ NMake \/ NAgain \/ NBoot)

Next == \/ Natives \/ Intend \/ Intend2 \/ Aside \/ Hand \/ HandFail \/ Copy \/ CopyFail \/ Back \/ TakeBack \/ Retire
        \/ Drop \/ Commit \/ CommitHeld \/ CommitRefused \/ Again \/ Release \/ Clean \/ Hand2 \/ Hand2Fail \/ Copy2 \/ Copy2Fail \/ Mark2 \/ Release2
        \/ Clean2 \/ Place \/ PlaceFail \/ CommitSwap \/ CleanSwap \/ UnSwap
        \/ Fill \/ Room \/ Chmod \/ Put \/ PutOld \/ RmOld \/ Stop \/ Retry \/ Boot

Spec == Init /\ [][Next]_vars

Own(n) == IF n = N /\ usr THEN "usr" ELSE "src"
Private == (~replay /\ ~Older) =>
             /\ \A n \in {N, S} :
                   (files[n] # {} /\ n \notin hidden) => View(n) \in {Own(n), "closed"}
             /\ (row[O].com /\ files[O] # {} /\ O \notin hidden) => row[O].own \in {"src", "closed"}

Below == (~replay /\ ~Older /\ pc = "idle") =>
           /\ row[O].com => files[O] = {} \/ O \in hidden
           /\ (Lacks(N) /\ N \notin hidden \cup held /\ (Mode = "native" => Sent)) => N \in below

AsBefore == /\ files[O] = Files /\ row[O] = Real /\ files[N] = {}
            /\ \/ dir[N] /\ guest = "theirs"
               \/ /\ dir[N] = Existing /\ (Existing => row[N].own = "tgt")
                  /\ (~Existing => ~row[N].here)
Renamed == /\ files[N] = Files /\ dir[O] = (tenant = "theirs") /\ files[O] = {}
           /\ row[N].num = "src" /\ row[N].links /\ ~row[N].vac /\ row[N].own = Own(N)
Settled == (pc = "idle" /\ j1 = "none" /\ j2 = "none") =>
             /\ AsBefore \/ Renamed
             /\ files[S] = {} /\ (dir[S] => tgt = S) /\ ~(row[S].here /\ ~row[S].vac)
Kept == /\ \A f \in Files : \E n \in Names : f \in files[n]
        /\ guest # "gone" /\ tenant # "gone"
        /\ tenant = "theirs" => dir[O] /\ (row[O] = Guest \/ (Mode = "native" /\ row[O].own = "guest"))
        /\ (guest = "theirs" /\ (home \/ Upgrade = 0)) => dir[N] /\ row[N].num # "src" /\ N \notin held
Named == files[S] # {} => j2 # "none"
Returned == (pc = "idle" /\ ~Sent /\ ~usr /\ guest = "none" /\ tenant = "none" /\ saved # "older") =>
              AsBefore \/ Renamed
Chosen == usr => View(N) = "usr"
NotArrived == saved # "arrived"
NotRenamed == ~(pc = "idle" /\ stops > 0 /\ j1 = "none" /\ j2 = "none" /\ Renamed)
NotUnfinished == ~(pc = "idle" /\ j1 # "none" /\ files[T] # {} /\ T \notin hidden)
NotHome == ~(pc = "idle" /\ j1 = "none" /\ j2 = "none" /\ goal = O /\ files[O] = Files)
====
