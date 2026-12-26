---- MODULE FolderRights ----
(* A folder that is renamed by copying never shows its files to others, under the new name (#2928) or
   the old one (#2955), whatever the metadata store refuses, wherever the kernel stops, and after the
   next start.

   The folder "old" (O) has the files Files, an owner and mode ("src") that only its row in the
   metadata knows, and links, which are rows too. It is renamed to "new" (N), where with Existing
   there is an empty folder of another user ("tgt"). A folder without rights in a row belongs to
   root and is readable by all. "side" (S) is the folder .new.<uuid> or .slicc-empty-<uuid>.

   Mode    "direct": into N itself (OpfsFs.privateCopied, and moveTo when nothing is at N).
           "staged": over an empty folder on a root shared by tabs (moveTo with swap): into S, then
           the rows go from O to N (Commit), then the files from S to N.
           "swap": over an empty folder, by native moves (swapNative): the empty folder goes to S,
           then O to N in one step.
   Moves   the files move one by one, as in Chrome; else they are copied and O keeps its own.

   A row: here, vac (a mark where nothing is, or nothing is known yet), own (its rights), num (whose
   inode number it has), links, com (the mark of a copy that is committed, with its manifest).
     Intend   the journal, j1 for O and, staged, j2 from S to N. The two are one step here: a stop or
              a refusal between them leaves j1 alone, and the next start then moves O to S. Open.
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
     Drop     the empty folder at N is removed. Commit: meta.move. A refusal here is #2928. The mark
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
     Upgrade  until the first Stop the kernel is one without severalOwners, which writes "open" rows.
              The start after it is this kernel. UnSwap knows such a row too (olderTopAlone).
     Retry    the same kernel replays again. What it holds in memory for S isn't O's row: the rows
              don't move again once N has O's number (FixNumber).

   Private: while calls are served, a folder at N or S that has files and isn't hidden has the rights
   of O, is closed, or has those its owner gave it since. So has O once its row has moved, while the
   files that were copied are still there. With Upgrade this is so from the first start on.
   Settled: with an empty journal either O is as it was, and so is the empty folder, or N has all
   files, the links, O's number and the rights, and O and S are gone.

   Left out: files and folders below the folder, whose rights go in the same write, or, in a store
   that takes only one row at a time, before the folder's own (giveRights); a rename by one
   native move onto a free name, which has no journal (InodeNumbers); a single file (FileRights). The
   quota's "unmoved" (UserQuota), listings (RenameListing), cleaning (RenameJournal), records of older
   kernels but for Upgrade, other tabs while the rights are only held in memory (they see a folder at S
   that anyone may read until they take up the rename themselves), and mv's second try into N, which
   refuseUnfinished() stops while the journal has the first.

   Bounds: two files, Stops stops, one Chmod.

   Code (compared with this model; `npm run models -- --stamp FolderRights` after comparing again):
     src/fs/handed-rights.ts handedRights 1152e846
     src/fs/handed-rights.ts handOver 43264be1
     src/fs/handed-rights.ts topAlone 82df0433
     src/fs/handed-rights.ts covered 3b441f45
     src/fs/handed-rights.ts leftRights 88bdff0b
     src/fs/handed-rights.ts takeBack d1bca5e0
     src/fs/handed-rights.ts withRights 54126db9
     src/fs/opfs.ts OpfsFs.moveTo 8bd5e140
     src/fs/opfs.ts OpfsFs.handRights 9b06b779
     src/fs/opfs.ts OpfsFs.giveRights fb1edcc1
     src/fs/opfs.ts OpfsFs.holdMissing 2079ac30
     src/fs/opfs.ts OpfsFs.commitHeld d15537fd
     src/fs/opfs.ts OpfsFs.returnRights bbc2d010
     src/fs/opfs.ts OpfsFs.swapNative 2c150e26
     src/fs/opfs.ts OpfsFs.privateCopy 0990ae30
     src/fs/opfs.ts OpfsFs.privateCopied b070f737
     src/fs/opfs.ts OpfsFs.commitPrivateCopy 6e835c13
     src/fs/opfs.ts OpfsFs.rollBack 3fe1c6b2
     src/fs/opfs.ts OpfsFs.finishRename 9c3def80
     src/fs/opfs.ts OpfsFs.finishPrivateSwap 177f90a2
     src/fs/opfs.ts OpfsFs.resumeCopiedTree c6b99be4
     src/fs/opfs.ts OpfsFs.resumeCoordinatedCopy 3cc325f2
     src/fs/opfs.ts OpfsFs.deferReplay bae127d0
*)
EXTENDS Naturals

CONSTANTS Mode, Existing, Moves, Stops, FixHand, FixStaged, FixBack, FixMark, FixPlaced,
          FixReplaced, FixMissing, FixClosed, FixNumber, FixLeft, FixSeveral, FixOpen, Upgrade, Tight

ASSUME Mode \in {"staged", "swap"} => Existing

Files == {1, 2}
O == "old"
N == "new"
S == "side"
Names == {O, N, S}
T == IF Mode = "staged" THEN S ELSE N

None == [here |-> FALSE, vac |-> FALSE, own |-> "root", num |-> "none", links |-> FALSE, com |-> FALSE]
Real == [here |-> TRUE, vac |-> FALSE, own |-> "src", num |-> "src", links |-> TRUE, com |-> FALSE]
Empty == [Real EXCEPT !.own = "tgt", !.num = "tgt", !.links = FALSE]
Mark == [None EXCEPT !.here = TRUE, !.vac = TRUE, !.num = "fresh"]
Committed == [Mark EXCEPT !.com = TRUE]
Left == IF FixLeft THEN {[Committed EXCEPT !.own = own] : own \in {"src", "closed"}} ELSE {Committed}

VARIABLES files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr
Older == Upgrade /\ stops = 0
Given == {"src"} \cup (IF ~Tight THEN {} ELSE IF FixSeveral /\ ~Older THEN {"closed"} ELSE {"open"})
vars == <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr>>

Init ==
  /\ files = [n \in Names |-> IF n = O THEN Files ELSE {}]
  /\ dir = [n \in Names |-> n = O \/ (n = N /\ Existing)]
  /\ tgt = IF Existing THEN N ELSE "none"
  /\ row = [n \in Names |-> IF n = O THEN Real ELSE IF n = N /\ Existing THEN Empty ELSE None]
  /\ j1 = "none" /\ j2 = "none" /\ saved = "root" /\ before = None
  /\ pc = "start" /\ replay = FALSE /\ hidden = {} /\ held = {} /\ full = FALSE /\ stops = 0 /\ usr = FALSE

From == IF pc \in {"copy2", "mark2", "release2", "clean2", "hand2"} THEN S ELSE O
View(n) == IF n \in held THEN "src" ELSE row[n].own

Failed ==
  /\ pc' = "idle" /\ replay' = FALSE
  /\ hidden' = IF replay THEN hidden \cup {From} ELSE hidden \ {From}
  /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, held, full, stops, usr>>

Intend ==
  /\ pc = "start"
  /\ IF full THEN /\ pc' = "idle" /\ UNCHANGED <<j1, j2, saved>>
     ELSE /\ j1' = "copy" /\ j2' = (IF Mode = "staged" THEN "copy" ELSE "none")
          /\ saved' = row[N].own
          /\ pc' = IF Mode = "swap" THEN "aside" ELSE "hand"
  /\ UNCHANGED <<files, dir, tgt, row, before, replay, hidden, held, full, stops, usr>>

Aside ==
  /\ pc = "aside"
  /\ dir' = [dir EXCEPT ![N] = FALSE, ![S] = TRUE] /\ tgt' = S
  /\ pc' = "hand"
  /\ UNCHANGED <<files, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>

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
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, replay, hidden, full, stops, usr>>
HandFail ==
  /\ pc = "hand" /\ ~Skips(T) /\ (full \/ Tight)
  /\ IF replay THEN Failed
     ELSE /\ full \/ Mode # "staged"
          /\ before' = row[T] /\ pc' = "back"
          /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, replay, hidden, held, full, stops, usr>>

CopyOne(a, b) ==
  /\ \E f \in files[a] \ files[b] :
       files' = [files EXCEPT ![b] = @ \cup {f}, ![a] = IF Moves THEN @ \ {f} ELSE @]
  /\ dir' = [dir EXCEPT ![b] = TRUE]
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr>>
Copied(a, b, next) ==
  /\ files[a] \subseteq files[b]
  /\ dir' = [dir EXCEPT ![b] = TRUE]
  /\ pc' = next
  /\ UNCHANGED <<files, tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>

Copy == pc = "copy" /\ (CopyOne(O, T) \/
        Copied(O, T, IF Mode = "staged" /\ ~replay THEN "drop" ELSE "commit"))
CopyFail == /\ pc = "copy" /\ files[O] \ files[T] # {} /\ ~Moves
            /\ IF replay THEN Failed
               ELSE /\ pc' = "back"
                    /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>

Back ==
  /\ pc = "back"
  /\ files' = [files EXCEPT ![O] = Files, ![T] = {}]
  /\ dir' = [n \in Names |-> n = O \/ (n = N /\ Existing)]
  /\ tgt' = IF Existing THEN N ELSE "none"
  /\ pc' = "takeback"
  /\ UNCHANGED <<row, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>
TakeBack ==
  /\ pc = "takeback"
  /\ IF full THEN Failed
     ELSE /\ row' = IF FixBack THEN [row EXCEPT ![T] = before] ELSE row
          /\ held' = held \ {T}
          /\ pc' = "retire"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
Retire ==
  /\ pc = "retire"
  /\ IF full THEN Failed
     ELSE /\ j1' = "none" /\ j2' = "none" /\ pc' = "idle" /\ replay' = FALSE
          /\ UNCHANGED <<files, dir, tgt, row, saved, before, hidden, held, full, stops, usr>>

Drop ==
  /\ pc = "drop"
  /\ dir' = [dir EXCEPT ![N] = FALSE] /\ tgt' = "none"
  /\ row' = IF full THEN row ELSE [row EXCEPT ![N] = Mark]
  /\ pc' = "commit"
  /\ UNCHANGED <<files, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>

Commit ==
  /\ pc \in {"commit", "commit2"}
  /\ IF full THEN Failed
     ELSE /\ LET to == IF replay THEN T ELSE N
             IN /\ \E left \in Left :
                     row' = IF row[O].vac THEN [row EXCEPT ![O] = left]
                            ELSE [row EXCEPT ![to] = row[O], ![O] = left]
                /\ held' = held \ {to}
          /\ pc' = "release"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
CommitHeld ==
  /\ Tight /\ pc = "commit" /\ ~full /\ ~replay /\ Mode = "staged" /\ S \notin held /\ row[S].here
  /\ row' = [row EXCEPT ![S] = None] /\ held' = held \cup {S}
  /\ pc' = "commit2"
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
Again ==
  /\ pc = "commit2" /\ ~full
  /\ \/ /\ \E own \in Given : row' = [row EXCEPT ![S] = Handed(S, own, TRUE)]
        /\ held' = held \ {S}
     \/ UNCHANGED <<row, held>>
  /\ pc' = "idle"
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
CommitRefused ==
  /\ Tight /\ pc = "commit" /\ ~full /\ (replay \/ Mode = "direct" \/ S \in held) /\ Failed

Release ==
  /\ pc = "release"
  /\ IF full THEN Failed
     ELSE /\ hidden' = hidden \cup {O} /\ j1' = "clean" /\ pc' = "clean"
          /\ UNCHANGED <<held, files, dir, tgt, row, j2, saved, before, replay, full, stops, usr>>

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
  /\ UNCHANGED <<held, tgt, j2, saved, before, full, stops, usr>>

Occupied(n) == n \in held \/ (row[n].here /\ ~row[n].vac)
MovesRows == Occupied(S) /\ ~(FixNumber /\ row[N].num = "src")
FromS == [row[S] EXCEPT !.here = TRUE, !.vac = FALSE, !.num = "src", !.own = View(S)]

Hand2 ==
  /\ pc = "hand2"
  /\ IF ~dir[S]
     THEN IF full THEN Failed
          ELSE /\ j2' = "none" /\ pc' = "idle" /\ replay' = FALSE
               /\ row' = IF MovesRows THEN [row EXCEPT ![N] = FromS, ![S] = None]
                         ELSE [row EXCEPT ![S] = None]
               /\ held' = held \ {S}
               /\ UNCHANGED <<files, dir, tgt, j1, saved, before, hidden, full, stops, usr>>
     ELSE IF tgt = N
     THEN /\ dir' = [dir EXCEPT ![N] = FALSE] /\ tgt' = "none"
          /\ row' = IF full THEN row ELSE [row EXCEPT ![N] = Mark]
          /\ UNCHANGED <<files, j1, j2, saved, before, pc, replay, hidden, held, full, stops, usr>>
     ELSE /\ pc' = "copy2"
          /\ IF Skips(N) THEN UNCHANGED <<row, held>>
             ELSE /\ ~full /\ held' = held \ {N}
                  /\ \E own \in Given : row' = [row EXCEPT ![N] = Handed(N, own, FALSE)]
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
Hand2Fail == /\ pc = "hand2" /\ dir[S] /\ tgt # N /\ ~Skips(N) /\ (full \/ Tight)
             /\ Failed

Copy2 == pc = "copy2" /\ (CopyOne(S, N) \/ Copied(S, N, "mark2"))
Copy2Fail == pc = "copy2" /\ files[S] \ files[N] # {} /\ ~Moves /\ Failed

Mark2 ==
  /\ pc = "mark2"
  /\ IF full THEN Failed
     ELSE /\ LET marked == [Committed EXCEPT !.own = IF FixMark THEN View(S) ELSE "root"]
             IN row' = IF replay /\ MovesRows THEN [row EXCEPT ![N] = FromS, ![S] = Committed]
                       ELSE [row EXCEPT ![S] = marked]
          /\ held' = held \ {S}
          /\ pc' = "release2"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
Release2 ==
  /\ pc = "release2"
  /\ IF full THEN Failed
     ELSE /\ hidden' = hidden \cup {S} /\ j2' = "clean" /\ pc' = "clean2"
          /\ UNCHANGED <<held, files, dir, tgt, row, j1, saved, before, replay, full, stops, usr>>
Clean2 ==
  /\ pc = "clean2"
  /\ files' = [files EXCEPT ![S] = {}] /\ dir' = [dir EXCEPT ![S] = FALSE]
  /\ hidden' = IF full THEN hidden \cup {S} ELSE hidden \ {S}
  /\ j2' = (IF full THEN j2 ELSE "none")
  /\ row' = IF full THEN row ELSE [row EXCEPT ![S] = None]
  /\ pc' = "idle" /\ replay' = FALSE
  /\ UNCHANGED <<held, tgt, j1, saved, before, full, stops, usr>>

Place ==
  /\ pc = "place"
  /\ files' = [files EXCEPT ![O] = {}, ![N] = Files]
  /\ dir' = [dir EXCEPT ![O] = FALSE, ![N] = TRUE]
  /\ pc' = "commitswap"
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>
PlaceFail == /\ pc = "place" /\ pc' = "back"
             /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>
CommitSwap ==
  /\ pc = "commitswap"
  /\ IF full THEN Failed
     ELSE /\ row' = [row EXCEPT ![N] = row[O], ![O] = Mark] /\ pc' = "cleanswap"
          /\ held' = held \ {N}
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
CleanSwap ==
  /\ pc = "cleanswap"
  /\ dir' = [dir EXCEPT ![S] = FALSE] /\ tgt' = "none"
  /\ j1' = (IF full THEN j1 ELSE "none")
  /\ pc' = "idle" /\ replay' = FALSE
  /\ UNCHANGED <<files, row, j2, saved, before, hidden, held, full, stops, usr>>
UnSwap ==
  /\ pc = "unswap"
  /\ dir' = [dir EXCEPT ![S] = FALSE, ![N] = TRUE] /\ tgt' = N
  /\ IF full THEN pc' = "retire" /\ UNCHANGED row
     ELSE /\ row' = IF FixReplaced /\ (\/ row[N].own = "src" \/ (FixClosed /\ row[N].own = "closed")
                                       \/ (FixOpen /\ row[N].own = "open"))
                    THEN [row EXCEPT ![N].own = saved] ELSE row
          /\ pc' = "retire"
  /\ UNCHANGED <<files, j1, j2, saved, before, replay, hidden, held, full, stops, usr>>

Fill == /\ ~full /\ full' = TRUE /\ pc \notin {"start"}
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, stops, usr>>
Room == /\ full /\ pc = "idle" /\ full' = FALSE
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, held, stops, usr>>
Chmod == /\ pc = "idle" /\ ~full /\ ~usr /\ row[N].num = "src" /\ ~row[N].vac
         /\ usr' = TRUE /\ row' = [row EXCEPT ![N].own = "usr"] /\ held' = held \ {N}
         /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, pc, replay, hidden, full, stops>>
Stop == /\ pc # "start" /\ stops < Stops
        /\ stops' = stops + 1 /\ pc' = "boot" /\ replay' = TRUE /\ hidden' = {} /\ held' = {}
        /\ full' \in BOOLEAN
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, usr>>
Retry == /\ pc = "idle" /\ (j1 # "none" \/ j2 # "none") /\ pc' = "boot" /\ replay' = TRUE
         /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, hidden, held, full, stops, usr>>
Boot ==
  /\ pc = "boot"
  /\ LET first == IF j1 = "none" THEN After
                  ELSE IF Mode = "swap"
                       THEN IF row[N].num = "src" THEN "cleanswap"
                            ELSE IF dir[O] THEN "unswap" ELSE "commitswap"
                  ELSE IF j1 = "clean" THEN "clean"
                  ELSE IF row[O].com THEN "release" ELSE "hand"
     IN pc' = first /\ replay' = (first # "idle")
  /\ held' = held \cup
       {n \in {N, S} : /\ dir[n]
                       /\ (FixMissing /\ row[n].own = "root") \/ (FixOpen /\ row[n].own = "open")
                       /\ IF Mode = "swap" THEN n = N /\ j1 = "copy" /\ row[N].num # "src" /\ ~dir[O]
                          ELSE \/ (n = T /\ j1 = "copy" /\ ~row[O].com)
                               \/ (j2 = "copy" /\ n = (IF row[N].num = "src" THEN S ELSE N))}
  /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, hidden, full, stops, usr>>

Next == \/ Intend \/ Aside \/ Hand \/ HandFail \/ Copy \/ CopyFail \/ Back \/ TakeBack \/ Retire
        \/ Drop \/ Commit \/ CommitHeld \/ CommitRefused \/ Again \/ Release \/ Clean \/ Hand2 \/ Hand2Fail \/ Copy2 \/ Copy2Fail \/ Mark2 \/ Release2
        \/ Clean2 \/ Place \/ PlaceFail \/ CommitSwap \/ CleanSwap \/ UnSwap
        \/ Fill \/ Room \/ Chmod \/ Stop \/ Retry \/ Boot

Spec == Init /\ [][Next]_vars

Own(n) == IF n = N /\ usr THEN "usr" ELSE "src"
Private == (~replay /\ ~Older) =>
             /\ \A n \in {N, S} :
                   (files[n] # {} /\ n \notin hidden) => View(n) \in {Own(n), "closed"}
             /\ (row[O].com /\ files[O] # {} /\ O \notin hidden) => row[O].own \in {"src", "closed"}

AsBefore == /\ files[O] = Files /\ row[O] = Real /\ files[N] = {}
            /\ dir[N] = Existing /\ (Existing => row[N].own = "tgt")
            /\ (~Existing => ~row[N].here)
Renamed == /\ files[N] = Files /\ ~dir[O] /\ files[O] = {}
           /\ row[N].num = "src" /\ row[N].links /\ ~row[N].vac /\ row[N].own = Own(N)
Settled == (pc = "idle" /\ j1 = "none" /\ j2 = "none") =>
             /\ AsBefore \/ Renamed
             /\ files[S] = {} /\ (dir[S] => tgt = S) /\ ~(row[S].here /\ ~row[S].vac)
NotRenamed == ~(pc = "idle" /\ stops > 0 /\ j1 = "none" /\ j2 = "none" /\ Renamed)
NotUnfinished == ~(pc = "idle" /\ j1 # "none" /\ files[T] # {} /\ T \notin hidden)
====
