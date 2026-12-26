---- MODULE FolderRights ----
(* A folder that is renamed by copying never shows its files to others under the new name, whatever
   the metadata store refuses, wherever the kernel stops, and after the next start (#2928).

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
              is a mark (FixStaged), so that the replay of j2 doesn't take it for O's own row.
     Copy     one file. CopyFail: no room for its bytes. Back*: the files go back (rollBack, the
              catch of privateCopied, reset in swapNative), takeBack() gives N the rights it had
              (FixBack), the journal is retired. A refusal there leaves the journal.
     Drop     the empty folder at N is removed. Commit: meta.move. A refusal here is #2928.
     Release  the journal says that only cleaning is left and the source is hidden (hidden); then
              Clean removes it. The mark of S keeps the rights until then (FixMark).
     Aside, Place, Commit, Clean: the steps of "swap".
     Fill     from now on the store refuses every write, until there is Room again.
     Chmod    once N has O's row, its owner changes the mode ("usr").
     Stop     the kernel ends at any step: hidden is forgotten. Boot: finishRenames() replays j1,
              then j2 (resumeCopiedTree, resumeCoordinatedCopy, finishPrivateSwap). A replay that
              fails is deferred and hides its source (deferReplay); j2 waits for j1.
              The replay hands the rights over too, but not to a row that already has O's number
              (FixPlaced). A replay of "swap" that finds O still there puts the empty folder back,
              and its rights, which the journal keeps (FixReplaced).

   Private: while calls are served, a folder at N or S that has files and isn't hidden has the rights
   of O, or those its owner gave it since. Settled: with an empty journal either O is as it was, and
   so is the empty folder, or N has all files, the links, O's number and the rights, and O and S are
   gone.

   Left out: files and folders below the folder, whose rights go in the same write; a rename by one
   native move onto a free name, which has no journal (InodeNumbers); O itself between Commit and
   Clean: when the store refuses Release, O has files and no rights until the next start. Open. The
   quota's "unmoved" (UserQuota), listings (RenameListing), cleaning (RenameJournal), records of older
   kernels, and mv's second try into N, which refuseUnfinished() stops while the journal has the first.

   Bounds: two files, Stops stops, one Chmod.

   Code (compared with this model; `npm run models -- --stamp FolderRights` after comparing again):
     src/fs/handed-rights.ts handedRights 5284c5f9
     src/fs/handed-rights.ts handOver 43264be1
     src/fs/handed-rights.ts takeBack ff106b0f
     src/fs/handed-rights.ts withRights 4bb36112
     src/fs/opfs.ts OpfsFs.moveTo 1e1dd348
     src/fs/opfs.ts OpfsFs.handRights 9ea205b9
     src/fs/opfs.ts OpfsFs.returnRights 014d6262
     src/fs/opfs.ts OpfsFs.swapNative e55f6a9b
     src/fs/opfs.ts OpfsFs.privateCopy 0990ae30
     src/fs/opfs.ts OpfsFs.privateCopied 939d34bf
     src/fs/opfs.ts OpfsFs.commitPrivateCopy ba1b1ff2
     src/fs/opfs.ts OpfsFs.rollBack 3fe1c6b2
     src/fs/opfs.ts OpfsFs.finishPrivateSwap 177f90a2
     src/fs/opfs.ts OpfsFs.resumeCopiedTree a6e67358
     src/fs/opfs.ts OpfsFs.resumeCoordinatedCopy a518d799
     src/fs/opfs.ts OpfsFs.deferReplay bae127d0
*)
EXTENDS Naturals

CONSTANTS Mode, Existing, Moves, Stops, FixHand, FixStaged, FixBack, FixMark, FixPlaced,
          FixReplaced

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

VARIABLES files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, full, stops, usr
vars == <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, full, stops, usr>>

Init ==
  /\ files = [n \in Names |-> IF n = O THEN Files ELSE {}]
  /\ dir = [n \in Names |-> n = O \/ (n = N /\ Existing)]
  /\ tgt = IF Existing THEN N ELSE "none"
  /\ row = [n \in Names |-> IF n = O THEN Real ELSE IF n = N /\ Existing THEN Empty ELSE None]
  /\ j1 = "none" /\ j2 = "none" /\ saved = "root" /\ before = None
  /\ pc = "start" /\ replay = FALSE /\ hidden = {} /\ full = FALSE /\ stops = 0 /\ usr = FALSE

From == IF pc \in {"copy2", "mark2", "release2", "clean2", "hand2"} THEN S ELSE O
Failed == /\ pc' = "idle"
          /\ replay' = FALSE
          /\ hidden' = IF replay THEN hidden \cup {From} ELSE hidden \ {From}
          /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, full, stops, usr>>

Intend ==
  /\ pc = "start"
  /\ IF full THEN /\ pc' = "idle" /\ UNCHANGED <<j1, j2, saved>>
     ELSE /\ j1' = "copy" /\ j2' = (IF Mode = "staged" THEN "copy" ELSE "none")
          /\ saved' = row[N].own
          /\ pc' = IF Mode = "swap" THEN "aside" ELSE "hand"
  /\ UNCHANGED <<files, dir, tgt, row, before, replay, hidden, full, stops, usr>>

Aside ==
  /\ pc = "aside"
  /\ dir' = [dir EXCEPT ![N] = FALSE, ![S] = TRUE] /\ tgt' = S
  /\ pc' = "hand"
  /\ UNCHANGED <<files, row, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Handed(n, vac) == [row[n] EXCEPT !.here = TRUE, !.vac = vac, !.own = "src", !.com = FALSE]

Hand ==
  /\ pc = "hand"
  /\ IF ~FixHand \/ (replay /\ FixPlaced /\ row[T].num = "src")
     THEN /\ pc' = (IF Mode = "swap" THEN "place" ELSE "copy") /\ UNCHANGED <<row, before>>
     ELSE /\ ~full
          /\ before' = row[T]
          /\ row' = [row EXCEPT ![T] = Handed(T, Mode = "staged" /\ ~replay /\ FixStaged)]
          /\ pc' = IF Mode = "swap" THEN "place" ELSE "copy"
  /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, replay, hidden, full, stops, usr>>
HandFail == /\ pc = "hand" /\ full /\ FixHand /\ ~(replay /\ FixPlaced /\ row[T].num = "src")
            /\ IF replay THEN Failed
               ELSE /\ before' = row[T] /\ pc' = "back"
                    /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, replay, hidden, full, stops, usr>>

CopyOne(a, b) ==
  /\ \E f \in files[a] \ files[b] :
       files' = [files EXCEPT ![b] = @ \cup {f}, ![a] = IF Moves THEN @ \ {f} ELSE @]
  /\ dir' = [dir EXCEPT ![b] = TRUE]
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, pc, replay, hidden, full, stops, usr>>
Copied(a, b, next) ==
  /\ files[a] \subseteq files[b]
  /\ dir' = [dir EXCEPT ![b] = TRUE]
  /\ pc' = next
  /\ UNCHANGED <<files, tgt, row, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Copy == pc = "copy" /\ (CopyOne(O, T) \/
        Copied(O, T, IF Mode = "staged" /\ ~replay THEN "drop" ELSE "commit"))
CopyFail == /\ pc = "copy" /\ files[O] \ files[T] # {} /\ ~Moves
            /\ IF replay THEN Failed
               ELSE /\ pc' = "back"
                    /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Back ==
  /\ pc = "back"
  /\ files' = [files EXCEPT ![O] = Files, ![T] = {}]
  /\ dir' = [n \in Names |-> n = O \/ (n = N /\ Existing)]
  /\ tgt' = IF Existing THEN N ELSE "none"
  /\ pc' = "takeback"
  /\ UNCHANGED <<row, j1, j2, saved, before, replay, hidden, full, stops, usr>>
TakeBack ==
  /\ pc = "takeback"
  /\ IF full THEN Failed
     ELSE /\ row' = IF FixBack THEN [row EXCEPT ![T] = before] ELSE row
          /\ pc' = "retire"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
Retire ==
  /\ pc = "retire"
  /\ IF full THEN Failed
     ELSE /\ j1' = "none" /\ j2' = "none" /\ pc' = "idle" /\ replay' = FALSE
          /\ UNCHANGED <<files, dir, tgt, row, saved, before, hidden, full, stops, usr>>

Drop ==
  /\ pc = "drop"
  /\ dir' = [dir EXCEPT ![N] = FALSE] /\ tgt' = "none"
  /\ row' = IF full THEN row ELSE [row EXCEPT ![N] = Mark]
  /\ pc' = "commit"
  /\ UNCHANGED <<files, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Commit ==
  /\ pc = "commit"
  /\ IF full THEN Failed
     ELSE /\ row' = LET to == IF replay THEN T ELSE N
                    IN IF row[O].vac THEN [row EXCEPT ![O] = Committed]
                       ELSE [row EXCEPT ![to] = row[O], ![O] = Committed]
          /\ pc' = "release"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Release ==
  /\ pc = "release"
  /\ IF full THEN Failed
     ELSE /\ hidden' = hidden \cup {O} /\ j1' = "clean" /\ pc' = "clean"
          /\ UNCHANGED <<files, dir, tgt, row, j2, saved, before, replay, full, stops, usr>>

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
  /\ UNCHANGED <<tgt, j2, saved, before, full, stops, usr>>

Hand2 ==
  /\ pc = "hand2"
  /\ IF ~dir[S]
     THEN /\ IF full THEN Failed
             ELSE /\ j2' = "none" /\ pc' = "idle" /\ replay' = FALSE
                  /\ row' = IF row[S].here /\ ~row[S].vac
                            THEN [row EXCEPT ![N] = [row[S] EXCEPT !.num = "src"], ![S] = None]
                            ELSE [row EXCEPT ![S] = None]
                  /\ UNCHANGED <<files, dir, tgt, j1, saved, before, hidden, full, stops, usr>>
     ELSE IF tgt = N
     THEN /\ dir' = [dir EXCEPT ![N] = FALSE] /\ tgt' = "none"
          /\ row' = IF full THEN row ELSE [row EXCEPT ![N] = Mark]
          /\ UNCHANGED <<files, j1, j2, saved, before, pc, replay, hidden, full, stops, usr>>
     ELSE IF ~FixHand \/ (FixPlaced /\ row[N].num = "src")
     THEN /\ pc' = "copy2"
          /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, full, stops, usr>>
     ELSE IF full THEN Failed
     ELSE /\ row' = [row EXCEPT ![N] = Handed(N, FALSE)] /\ pc' = "copy2"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Copy2 == pc = "copy2" /\ (CopyOne(S, N) \/ Copied(S, N, "mark2"))
Copy2Fail == pc = "copy2" /\ files[S] \ files[N] # {} /\ ~Moves /\ Failed

Mark2 ==
  /\ pc = "mark2"
  /\ IF full THEN Failed
     ELSE /\ row' = LET own == IF FixMark THEN row[S].own ELSE "root"
                    IN IF replay /\ row[S].here /\ ~row[S].vac
                       THEN [row EXCEPT ![N] = [row[S] EXCEPT !.num = "src"], ![S] = Committed]
                       ELSE [row EXCEPT ![S] = [Committed EXCEPT !.own = own]]
          /\ pc' = "release2"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
Release2 ==
  /\ pc = "release2"
  /\ IF full THEN Failed
     ELSE /\ hidden' = hidden \cup {S} /\ j2' = "clean" /\ pc' = "clean2"
          /\ UNCHANGED <<files, dir, tgt, row, j1, saved, before, replay, full, stops, usr>>
Clean2 ==
  /\ pc = "clean2"
  /\ files' = [files EXCEPT ![S] = {}] /\ dir' = [dir EXCEPT ![S] = FALSE]
  /\ hidden' = IF full THEN hidden \cup {S} ELSE hidden \ {S}
  /\ j2' = (IF full THEN j2 ELSE "none")
  /\ row' = IF full THEN row ELSE [row EXCEPT ![S] = None]
  /\ pc' = "idle" /\ replay' = FALSE
  /\ UNCHANGED <<tgt, j1, saved, before, full, stops, usr>>

Place ==
  /\ pc = "place"
  /\ files' = [files EXCEPT ![O] = {}, ![N] = Files]
  /\ dir' = [dir EXCEPT ![O] = FALSE, ![N] = TRUE]
  /\ pc' = "commitswap"
  /\ UNCHANGED <<tgt, row, j1, j2, saved, before, replay, hidden, full, stops, usr>>
PlaceFail == /\ pc = "place" /\ pc' = "back"
             /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, replay, hidden, full, stops, usr>>
CommitSwap ==
  /\ pc = "commitswap"
  /\ IF full THEN Failed
     ELSE /\ row' = [row EXCEPT ![N] = row[O], ![O] = Mark] /\ pc' = "cleanswap"
          /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, replay, hidden, full, stops, usr>>
CleanSwap ==
  /\ pc = "cleanswap"
  /\ dir' = [dir EXCEPT ![S] = FALSE] /\ tgt' = "none"
  /\ j1' = (IF full THEN j1 ELSE "none")
  /\ pc' = "idle" /\ replay' = FALSE
  /\ UNCHANGED <<files, row, j2, saved, before, hidden, full, stops, usr>>
UnSwap ==
  /\ pc = "unswap"
  /\ dir' = [dir EXCEPT ![S] = FALSE, ![N] = TRUE] /\ tgt' = N
  /\ IF full THEN pc' = "retire" /\ UNCHANGED row
     ELSE /\ row' = IF FixReplaced /\ row[N].own = "src" THEN [row EXCEPT ![N].own = saved] ELSE row
          /\ pc' = "retire"
  /\ UNCHANGED <<files, j1, j2, saved, before, replay, hidden, full, stops, usr>>

Fill == /\ ~full /\ full' = TRUE /\ pc \notin {"start"}
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, stops, usr>>
Room == /\ full /\ pc = "idle" /\ full' = FALSE
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, pc, replay, hidden, stops, usr>>
Chmod == /\ pc = "idle" /\ ~full /\ ~usr /\ row[N].num = "src" /\ ~row[N].vac
         /\ usr' = TRUE /\ row' = [row EXCEPT ![N].own = "usr"]
         /\ UNCHANGED <<files, dir, tgt, j1, j2, saved, before, pc, replay, hidden, full, stops>>
Stop == /\ pc # "start" /\ stops < Stops
        /\ stops' = stops + 1 /\ pc' = "boot" /\ replay' = TRUE /\ hidden' = {}
        /\ full' \in BOOLEAN
        /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, usr>>
Boot ==
  /\ pc = "boot"
  /\ LET first == IF j1 = "none" THEN After
                  ELSE IF Mode = "swap"
                       THEN IF row[N].num = "src" THEN "cleanswap"
                            ELSE IF dir[O] THEN "unswap" ELSE "commitswap"
                  ELSE IF j1 = "clean" THEN "clean"
                  ELSE IF row[O].com THEN "release" ELSE "hand"
     IN pc' = first /\ replay' = (first # "idle")
  /\ UNCHANGED <<files, dir, tgt, row, j1, j2, saved, before, hidden, full, stops, usr>>

Next == \/ Intend \/ Aside \/ Hand \/ HandFail \/ Copy \/ CopyFail \/ Back \/ TakeBack \/ Retire
        \/ Drop \/ Commit \/ Release \/ Clean \/ Hand2 \/ Copy2 \/ Copy2Fail \/ Mark2 \/ Release2
        \/ Clean2 \/ Place \/ PlaceFail \/ CommitSwap \/ CleanSwap \/ UnSwap
        \/ Fill \/ Room \/ Chmod \/ Stop \/ Boot

Spec == Init /\ [][Next]_vars

Own(n) == IF n = N /\ usr THEN "usr" ELSE "src"
Private == ~replay => \A n \in {N, S} : files[n] # {} /\ n \notin hidden => row[n].own = Own(n)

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
