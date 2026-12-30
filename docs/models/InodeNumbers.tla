---- MODULE InodeNumbers ----
(* No two files have one inode number, whatever tabs rename, remove and make at the same time,
   where one of them stops, and after the next start.

   A file without a row in the metadata has the number of its path (H, inodeOf), so a rename
   carries that number away with the file and the path must not give it out again. The names are
   two in folder d (dp, dx), one in folder e (ep) and one elsewhere (k). at is the names at which
   there is a file. row is a name's metadata: here, vac (vacated, a mark left where nothing is),
   ino (0 for none) and taken: the number of this path is on a file elsewhere.

   Each of two tabs runs one operation at a time, in the steps of OpfsFs: the files first, then
   the metadata in one transaction (rowsAfterMove, rowsAfterRemove). A tab may stop between the
   two (Stop). Once no operation is half done the tabs may close and the kernel start again
   (Start: reconcile). If a row names where its file came from, there is no file there and the row
   there still has the number, the start moves that row first, as MoveM does (Fin, finishArrival). If
   it names the old name of a folder, it moves the rows of the whole folder, as DirM does (finishFolder).
   If the tab that wrote a file's row has stopped (who is 0), another tab that looks at the name does so
   while the kernel runs (TakeP, takeOver, landedLate): it notes both rows, and writes (TakeM, land) only if they are
   as they were (FixTook for the row of the old name). A folder's row names no tab, so that is for the start.
     Make(n)        a file at n; the row there is left as it is, so a mark gives its number, but a row that
                    is still there usually goes, so that the file has the number of its path again, or, if that is
                    on a file elsewhere (taken), a fresh one (prepareCreation, newRecord). With another tab
                    open a file that gets a row has a fresh number at once (ownNumber)
     MoveP, MoveM   a file renamed from a to b; MoveP is a stat of a (describe) and the move
     MoveH, MoveG   the same when a's owner and mode aren't those that b has already: before the move
                    (MoveG) b's row takes them (handFile), names a and its number (by, n), and keeps
                    the number and taken it had, and stays a mark or not (FixHanded), since it can be
                    that of a file that another tab has moved; a's row gets its number if it names none.
                    Only the tabs in Hands do this. MoveX: the
                    move failed, or a is gone, and b's row is as before (retract). MoveB: the store
                    refused MoveM and there was no file at b, so the file moves back (moveBack)
     MoveN          instead of MoveM, if the row isn't the one that the rename started with (src, Own):
                    another tab has made a file at a since. That row stays, and b gets a fresh number, since
                    that of a may have gone with another rename (moveBeside). It takes the place of FixLost,
                    so that guard only breaks without it (FixOwn)
     DirH, DirP, DirM
                    folder d renamed to e or e to d onto an empty one: the rows below move too.
                    Before the folder moves (DirP) a name below with rights of its own hands them to
                    its new name (DirH, handOver): a mark there becomes a row with the mark's number,
                    and where there was none the new row names none. The folder's own new row says where
                    it comes from (sent; it is kept in by of the name below). DirU: the move failed and the row
                    is as before (takeBack). DirB: the store refused DirM, so the folder moves back.
                    Nothing else runs in the two folders meanwhile: a rename that peers can see
                    waits for them and they for it, and is finished from its journal
                    (RenameJournal, RenameListing, FolderRights). A native one has no peers, so a stop there
                    ends the kernel and Start is next
     RemP, RemM     one name, or folder d with all in it, removed
     Look(n)        a stat or a listing of n (apart), which gives a file whose number a saved
                    row elsewhere has a number of its own
   With FixTaken a rename marks the row it leaves with taken, also below a renamed folder, and
   a row that lands on a taken name gets a number of its own unless it brings a number, and is
   taken itself unless that is the name's own come home. With FixRemove a removal leaves a taken
   mark, unless the file that has the number goes in the same removal. With FixStale the start
   keeps a taken row whose file is gone as a mark while a file has the number. With FixLost a
   rename whose row another tab removed since the stat takes a fresh number, not its path's.
   Older kernels did none of this, so with Saved the metadata starts with any two files on one
   number, or one on the number of a free name: with FixSplit the start gives the second of two
   rows that name one number a fresh one, and with FixLook it notes the numbers no taken row
   guards (carried) for Look to compare.

   With Refuse the store may refuse the metadata of a removal (RemF). The files are gone, so the tab
   hides the rows that stay in its memory (mem, KeptRights.removed) and reads what the removal would
   have left there, with FixRefused also the taken marks, even if the file with the number goes too:
   the rows are written one by one, so another tab may still see that file's row. Before its next move or removal lands it
   writes those rows (Sweep). A tab that stops forgets them; the rows in the store still say taken.

   Unique: while the kernel runs, no two names show one number (Shown: what stat answers, which
   is Look's answer). Kept: a file renamed while its row stays has the number it had.

   Configurations: InodeNumbers (two tabs, stops and starts) and InodeNumbersSaved (metadata of
   an older kernel) and InodeNumbersRefused (at most one refused removal or move) hold, and so do the
   three with Handed in their name, in which both tabs hand rights over. Broken: one for each guard, and BrokenReach* show that a mark is taken
   over, that a number comes home and that Look finds a pair.

   Bounds: Ops operations and two tabs; a fresh number is one no row, tab or carried has. The Handed
   configurations have fewer operations. With as many as the others they hold too (10, 23 and 23 M
   states, 3.7 GB, up to 9 minutes on one core): run those by hand after changing the model. Left
   out: folders' own numbers and childIdentity, which only add fresh numbers; a rename of d with
   something at dx; the copy of a rename without a move (RenameJournal); writers outside the
   kernel; a tab that starts while another runs, which does FixSplit and FixLook but not the
   removal of stale rows; a start whose writes are refused; the row FixSplit changed, which the same start does not remove.

   Code (compared with this model; `npm run models -- --stamp InodeNumbers` after comparing again):
     src/fs/meta.ts rowsAfterMove 185fb6a4
     src/fs/meta.ts rowsAfterRemove 2f975b92
     src/fs/meta.ts vacatedAt 82835766
     src/fs/meta.ts IndexedDbMeta.moveTree 8171659d
     src/fs/meta.ts IndexedDbMeta.removeFile 63a2051d
     src/fs/meta.ts IndexedDbMeta.removeNow 47eb27f1
     src/fs/kept-rights.ts KeptRights.removed 5ed767c2
     src/fs/kept-rights.ts KeptRights.sweepRows 5800a296
     src/fs/handed-rights.ts handOver cd1f0080
     src/fs/handed-rights.ts takeBack d1bca5e0
     src/fs/handed-rights.ts withRights 54126db9
     src/fs/handed-rights.ts arrive af3bc9d5
     src/fs/handed-rights.ts arrived 70c0acf7
     src/fs/handed-rights.ts retract 3ac6520e
     src/fs/opfs.ts OpfsFs.handRights f3e23d23
     src/fs/opfs.ts OpfsFs.handFile dfe31ab7
     src/fs/opfs.ts OpfsFs.moveBack e7cfb9c8
     src/fs/opfs.ts OpfsFs.moveRecord 092378cc
     src/fs/opfs.ts OpfsFs.ownNumber 1278d418
     src/fs/opfs.ts OpfsFs.moveBeside e303c90d
     src/fs/opfs.ts startedWith 132c1cbf
     src/fs/opfs.ts newRecord e8c9eb30
     src/fs/opfs.ts OpfsFs.commitHeld d15537fd
     src/fs/opfs.ts OpfsFs.finishArrival 48b13772
     src/fs/opfs.ts OpfsFs.handFolder e6990ef3
     src/fs/opfs.ts OpfsFs.finishFolder c9d74f3e
     src/fs/opfs.ts OpfsFs.takeOver c6378076
     src/fs/opfs.ts OpfsFs.land 4003058d
     src/fs/opfs.ts OpfsFs.moveTo eaf4ea13
     src/fs/opfs.ts OpfsFs.apart ad4b167c
     src/fs/opfs.ts OpfsFs.separateInodes 18fc1a0a
     src/fs/opfs.ts OpfsFs.reconcile e710b8b9
     src/fs/opfs.ts OpfsFs.statOf f2a46263
     src/fs/opfs.ts OpfsFs.prepareCreation d23f17ac
*)
EXTENDS Naturals, FiniteSets

Off == FALSE
FixTook == TRUE
FixOwn == TRUE

CONSTANTS Ops, Saved, FixTaken, FixRemove, FixStale, FixSplit, FixLook, FixLost, Reach,
          Refuse, FixRefused, Hands, FixHanded

Names == {"dp", "dx", "ep", "k"}
Tabs == {1, 2}
H == [n \in Names |-> CASE n = "dp" -> 1 [] n = "dx" -> 2 [] n = "ep" -> 3 [] n = "k" -> 4]
None == [here |-> FALSE, vac |-> FALSE, ino |-> 0, taken |-> FALSE, by |-> "none", n |-> 0, who |-> 0]
Row(i, t) == [None EXCEPT !.here = TRUE, !.ino = i, !.taken = t]
Mark(i, t) == [Row(i, t) EXCEPT !.vac = TRUE]
Idle == [op |-> "idle", a |-> "k", b |-> "k", was |-> 0, old |-> None, free |-> FALSE, src |-> None]

VARIABLES at, row, tab, ops, on, carried, kept, reached, mem, refused
vars == <<at, row, tab, ops, on, carried, kept, reached, mem, refused>>

NoMem == [on |-> FALSE, seen |-> None, left |-> None]
Clean == [n \in Names |-> NoMem]
View(t, n) == IF mem[t][n].on /\ mem[t][n].seen = row[n] THEN mem[t][n].left ELSE row[n]
Number(t, n) == IF View(t, n).ino # 0 THEN View(t, n).ino ELSE H[n]
Free == (5..40) \ ({row[n].ino : n \in Names} \cup {tab[t].was : t \in Tabs} \cup carried
                   \cup {mem[t][n].left.ino : t \in Tabs, n \in Names})
Fresh(k) == CHOOSE i \in Free : Cardinality({j \in Free : j < i}) = k
Holds(t, i) == \E n \in Names : View(t, n).here /\ ~View(t, n).vac /\ View(t, n).ino = i
Pair(t, n) == FixLook /\ View(t, n).ino = 0 /\ H[n] \in carried /\ Holds(t, H[n])
Shown(t, n) == IF Pair(t, n) THEN 1000 + H[n] ELSE Number(t, n)

Init ==
  /\ mem = [t \in Tabs |-> Clean] /\ refused = FALSE
  /\ ops = 0 /\ carried = {} /\ kept = TRUE /\ reached = {}
  /\ tab = [t \in Tabs |-> Idle]
  /\ on = ~Saved
  /\ IF ~Saved
     THEN /\ at = {}
          /\ row = [n \in Names |-> None]
     ELSE \E a, b \in Names, i \in {1, 3}, second \in BOOLEAN, there \in BOOLEAN :
            /\ a # b /\ H[a] # i
            /\ second \/ H[b] = i
            /\ at = IF there THEN {a, b} ELSE {a}
            /\ row = [n \in Names |->
                 IF n = a THEN Row(i, FALSE)
                 ELSE IF n = b /\ second /\ there THEN Row(i, FALSE) ELSE None]

Busy == \E t \in Tabs : tab[t].op # "idle"
Renaming == \E t \in Tabs : tab[t].op \in {"hand", "dir"}
Begin(t) == on /\ tab[t].op = "idle" /\ ops < Ops /\ ~Renaming

Live(r) == r.here /\ ~r.vac
Make(t, n) ==
  /\ Begin(t) /\ n \notin at
  /\ at' = at \cup {n}
  /\ ops' = ops + 1
  /\ reached' = IF Reach /\ View(t, n).vac /\ View(t, n).taken THEN reached \cup {"mark"} ELSE reached
  /\ row' \in {row, IF ~Live(row[n]) \/ mem[t][n].on THEN row
                    ELSE [row EXCEPT ![n] = IF @.taken THEN Mark(Fresh(0), TRUE) ELSE None],
              IF row[n].vac \/ row[n].taken \/ mem[t][n].on THEN row ELSE [row EXCEPT ![n] = Row(Fresh(0), FALSE)]}
  /\ UNCHANGED <<tab, on, carried, kept, mem, refused>>

Landed(r, n, over, fresh) ==
  IF ~r.here THEN (IF over.taken /\ FixTaken THEN Row(fresh, TRUE) ELSE None)
  ELSE IF ~(over.taken /\ FixTaken) \/ r.ino = H[n] THEN [r EXCEPT !.taken = FALSE]
  ELSE [r EXCEPT !.taken = TRUE, !.ino = IF r.ino = 0 THEN fresh ELSE r.ino]
Gone(r, n) == r.taken \/ r.ino = H[n]

MoveP(t, a, b) ==
  /\ Begin(t) /\ a # b /\ a \in at
  /\ at' = (at \ {a}) \cup {b}
  /\ row' = IF Pair(t, a) THEN [row EXCEPT ![a] = Row(Fresh(0), TRUE)] ELSE row
  /\ tab' = [tab EXCEPT ![t] = [op |-> "move", a |-> a, b |-> b, free |-> Refuse /\ b \notin at,
                               was |-> IF Pair(t, a) THEN Fresh(0) ELSE Number(t, a), old |-> None,
                               src |-> row'[a]]]
  /\ ops' = ops + 1
  /\ UNCHANGED <<on, carried, kept, reached, mem, refused>>

MoveH(t, a, b) ==
  /\ t \in Hands /\ Begin(t) /\ a # b /\ a \in at
  /\ LET was == IF Pair(t, a) THEN Fresh(0) ELSE Number(t, a)
         own == [row[a] EXCEPT !.here = TRUE, !.vac = FALSE, !.ino = was, !.by = "none", !.n = 0, !.who = 0,
                               !.taken = @ \/ Pair(t, a)]
     IN /\ tab' = [tab EXCEPT ![t] = [op |-> "given", a |-> a, b |-> b, free |-> Refuse /\ b \notin at,
                                     was |-> was, old |-> row[b], src |-> own]]
        /\ row' = [row EXCEPT ![a] = own, ![b] = [@ EXCEPT !.here = TRUE, !.vac = @ \/ ~row[b].here \/ (~FixHanded /\ b \notin at),
                                                         !.by = a, !.n = was, !.who = t]]
  /\ mem[t] = Clean
  /\ ops' = ops + 1
  /\ UNCHANGED <<at, on, carried, kept, reached, mem, refused>>

MoveG(t) ==
  /\ tab[t].op = "given" /\ tab[t].a \in at
  /\ at' = (at \ {tab[t].a}) \cup {tab[t].b}
  /\ tab' = [tab EXCEPT ![t].op = "move", ![t].old = IF tab[t].free THEN @ ELSE None]
  /\ UNCHANGED <<row, ops, on, carried, kept, reached, mem, refused>>

TakenBack(t) ==
  LET b == tab[t].b
      now == [row[b] EXCEPT !.by = "none", !.n = 0, !.who = 0, !.vac = @ /\ tab[t].old.vac]
  IN IF row[b].by # tab[t].a THEN row
     ELSE [row EXCEPT ![b] = IF now.ino = 0 /\ ~now.taken /\ ~tab[t].old.here THEN None ELSE now]

MoveX(t) ==
  /\ tab[t].op = "given"
  /\ row' = TakenBack(t)
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, kept, reached, mem, refused>>

Own(t) ==
  LET was == tab[t].src
      now == row[tab[t].a]
  IN /\ was.here = now.here /\ was.vac = now.vac /\ was.by = now.by /\ was.n = now.n
     /\ IF was.ino = 0 THEN now.ino \in {0, H[tab[t].a]} ELSE now.ino = was.ino

MoveB(t) ==
  /\ Refuse /\ ~refused /\ tab[t].op = "move" /\ tab[t].free /\ (Own(t) \/ ~FixOwn)
  /\ tab[t].a \notin at /\ tab[t].b \in at
  /\ at' = (at \ {tab[t].b}) \cup {tab[t].a}
  /\ row' = TakenBack(t)
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ refused' = TRUE
  /\ UNCHANGED <<ops, on, carried, kept, reached, mem>>

MoveN(t) ==
  /\ tab[t].op = "move" /\ FixOwn /\ ~Own(t)
  /\ mem[t] = Clean
  /\ row' = [row EXCEPT ![tab[t].b] = Landed(Row(Fresh(0), FALSE), tab[t].b, @, 0)]
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, kept, reached, mem, refused>>

MoveM(t) ==
  /\ tab[t].op = "move" /\ (Own(t) \/ ~FixOwn)
  /\ mem[t] = Clean
  /\ LET a == tab[t].a
         b == tab[t].b
         src == Row(IF FixLost /\ row[a].ino = 0 /\ tab[t].was # H[a]
                    THEN Fresh(2) ELSE Number(t, a), FALSE)
         to == Landed(src, b, row[b], Fresh(0))
         left == Mark(Fresh(1), FixTaken /\ (row[a].taken \/ to.ino = H[a]))
     IN /\ row' = [row EXCEPT ![a] = left, ![b] = to]
        /\ reached' = IF Reach /\ row[b].taken /\ to.ino = H[b] THEN reached \cup {"home"} ELSE reached
        /\ kept' = (kept /\ (Number(t, a) = tab[t].was => to.ino = tab[t].was))
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, mem, refused>>

Below(f) == IF f = "d" THEN {"dp", "dx"} ELSE {"ep"}

BelowNew(g) == IF g = "e" THEN "ep" ELSE "dp"
Folder == 1000

DirH(t, f, g, rights, sent) ==
  /\ Begin(t) /\ ~Busy /\ f # g /\ (f = "d" => "dx" \notin at /\ ~row["dx"].here)
  /\ Below(f) \cap at # {} /\ Below(g) \cap at = {}
  /\ LET b == BelowNew(g)
         given == IF ~rights THEN row[b]
                  ELSE IF row[b].here THEN [row[b] EXCEPT !.vac = FALSE] ELSE Row(0, FALSE)
     IN /\ row' = [row EXCEPT ![b] = IF sent THEN [given EXCEPT !.by = BelowNew(f), !.n = Folder, !.who = 0]
                                       ELSE given]
        /\ tab' = [tab EXCEPT ![t] = [op |-> "hand", a |-> f, b |-> g, was |-> 0, old |-> row[b],
                                     free |-> TRUE, src |-> None]]
  /\ ops' = ops + 1
  /\ UNCHANGED <<at, on, carried, kept, reached, mem, refused>>

DirP(t) ==
  /\ tab[t].op = "hand"
  /\ at' = (at \ Below(tab[t].a)) \cup {BelowNew(tab[t].b)}
  /\ tab' = [tab EXCEPT ![t].op = "dir"]
  /\ UNCHANGED <<row, ops, on, carried, kept, reached, mem, refused>>

DirU(t) ==
  /\ tab[t].op = "hand"
  /\ row' = [row EXCEPT ![BelowNew(tab[t].b)] = tab[t].old]
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, kept, reached, mem, refused>>

DirB(t) ==
  /\ Refuse /\ ~refused /\ tab[t].op = "dir"
  /\ at' = (at \ {BelowNew(tab[t].b)}) \cup {BelowNew(tab[t].a)}
  /\ row' = [row EXCEPT ![BelowNew(tab[t].b)] = tab[t].old]
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ refused' = TRUE
  /\ UNCHANGED <<ops, on, carried, kept, reached, mem>>

DirRows(r, a, k) ==
  LET b == IF a = "dp" THEN "ep" ELSE "dp"
      other == IF b = "dp" /\ r["dx"].here
               THEN IF r["dx"].taken /\ FixTaken THEN Row(Fresh(k + 2), TRUE) ELSE None
               ELSE r["dx"]
  IN [r EXCEPT ![b] = Landed(r[a], b, r[b], Fresh(k)),
               ![a] = IF FixTaken /\ r[a].here /\ Gone(r[a], a) THEN Mark(Fresh(k + 1), TRUE) ELSE None,
               !["dx"] = other]

DirM(t) ==
  /\ tab[t].op = "dir"
  /\ mem[t] = Clean
  /\ row' = DirRows(row, BelowNew(tab[t].a), 0)
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, kept, reached, mem, refused>>

RemP(t, ns) ==
  /\ Begin(t) /\ ns \cap at # {}
  /\ at' = at \ ns
  /\ tab' = [tab EXCEPT ![t] =
       [op |-> IF ns = {"dp", "dx"} THEN "remdir" ELSE "rem",
        a |-> CHOOSE n \in ns : TRUE, b |-> "k", was |-> 0, old |-> None, free |-> FALSE, src |-> None]]
  /\ ops' = ops + 1
  /\ UNCHANGED <<row, on, carried, kept, reached, mem, refused>>

RemM(t) ==
  /\ tab[t].op \in {"rem", "remdir"}
  /\ mem[t] = Clean
  /\ LET ns == IF tab[t].op = "remdir" THEN {"dp", "dx"} ELSE {tab[t].a}
         dying == {row[n].ino : n \in ns}
     IN row' = [n \in Names |->
          IF n \notin ns THEN row[n]
          ELSE IF FixRemove /\ row[n].taken /\ H[n] \notin dying
               THEN Mark(Fresh(H[n]), TRUE) ELSE None]
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, kept, reached, mem, refused>>

RemF(t) ==
  /\ Refuse /\ ~refused /\ tab[t].op \in {"rem", "remdir"}
  /\ LET ns == IF tab[t].op = "remdir" THEN {"dp", "dx"} ELSE {tab[t].a}
     IN mem' = [mem EXCEPT ![t] = [n \in Names |->
          IF n \notin ns \/ ~(row[n].here \/ View(t, n).here) THEN mem[t][n]
          ELSE [on |-> TRUE, seen |-> row[n],
                left |-> IF FixRefused /\ View(t, n).taken
                         THEN Mark(Fresh(H[n]), TRUE) ELSE None]]]
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ refused' = TRUE
  /\ UNCHANGED <<at, row, ops, on, carried, kept, reached>>

Sweep(t, n) ==
  /\ mem[t][n].on
  /\ row' = [row EXCEPT ![n] = View(t, n)]
  /\ mem' = [mem EXCEPT ![t][n] = NoMem]
  /\ UNCHANGED <<at, tab, ops, on, carried, kept, reached, refused>>

Look(t, n) ==
  /\ on /\ tab[t].op = "idle" /\ ~Renaming /\ n \in at /\ Pair(t, n)
  /\ row' = [row EXCEPT ![n] = Row(Fresh(0), TRUE)]
  /\ reached' = IF Reach THEN reached \cup {"pair"} ELSE reached
  /\ UNCHANGED <<at, tab, ops, on, carried, kept, mem, refused>>

Stop(t) ==
  /\ tab[t].op # "idle"
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ on' = (tab[t].op \notin {"hand", "dir"})
  /\ mem' = [mem EXCEPT ![t] = Clean]
  /\ row' = [n \in Names |-> IF row[n].who = t THEN [row[n] EXCEPT !.who = 0] ELSE row[n]]
  /\ UNCHANGED <<at, ops, carried, kept, reached, refused>>

Fin(r, b) ==
  LET a == r[b].by
      own == [r[b] EXCEPT !.by = "none", !.n = 0, !.who = 0]
      to == Landed(Row(r[b].n, FALSE), b, r[b], 0)
      left == Mark(Fresh(8 + H[b]), FixTaken /\ (r[a].taken \/ to.ino = H[a]))
  IN IF a = "none" THEN r
     ELSE IF r[b].n = Folder
     THEN IF b \in at /\ a \notin at THEN DirRows(r, a, 12)
          ELSE [r EXCEPT ![b] = IF own.here THEN own ELSE None]
     ELSE IF b \notin at
     THEN [r EXCEPT ![b] = IF own.ino = 0 /\ ~own.taken THEN None ELSE own]
     ELSE IF a \notin at /\ r[a].here /\ ~r[a].vac /\ r[a].ino = r[b].n
     THEN [r EXCEPT ![a] = left, ![b] = to]
     ELSE [r EXCEPT ![b] = [own EXCEPT !.vac = FALSE]]
TakeP(t, b) ==
  /\ t \in Hands /\ Begin(t) /\ row[b].by # "none" /\ row[b].n # Folder /\ row[b].who = 0
  /\ mem[t] = Clean
  /\ LET a == row[b].by
         way == IF b \notin at THEN 0
                ELSE IF a \notin at /\ row[a].here /\ ~row[a].vac /\ row[a].ino = row[b].n THEN 1 ELSE 2
     IN tab' = [tab EXCEPT ![t] = [op |-> "take", a |-> a, b |-> b, was |-> way, old |-> row[b],
                                  free |-> FALSE, src |-> row[a]]]
  /\ ops' = ops + 1
  /\ UNCHANGED <<at, row, on, carried, kept, reached, mem, refused>>

TakeM(t) ==
  /\ tab[t].op = "take"
  /\ LET a == tab[t].a
         b == tab[t].b
         own == [tab[t].old EXCEPT !.by = "none", !.n = 0]
         to == Landed(Row(tab[t].old.n, FALSE), b, row[b], 0)
         left == Mark(Fresh(1), FixTaken /\ (row[a].taken \/ to.ino = H[a]))
     IN row' = IF row[b] # tab[t].old \/ (tab[t].was = 1 /\ FixTook /\ row[a] # tab[t].src) THEN row
               ELSE IF tab[t].was = 0
               THEN [row EXCEPT ![b] = IF own.ino = 0 /\ ~own.taken THEN None ELSE own]
               ELSE IF tab[t].was = 1 THEN [row EXCEPT ![a] = left, ![b] = to]
               ELSE [row EXCEPT ![b] = [own EXCEPT !.vac = FALSE]]
  /\ tab' = [tab EXCEPT ![t] = Idle]
  /\ UNCHANGED <<at, ops, on, carried, kept, reached, mem, refused>>

Arrived == Fin(Fin(Fin(Fin(row, "dp"), "dx"), "ep"), "k")

Rank(r, n) == IF r[n].ino = H[n] THEN 0 ELSE H[n]
Second(r, n) ==
  /\ r[n].here /\ ~r[n].vac /\ r[n].ino # 0
  /\ \E m \in Names \ {n} :
       r[m].here /\ ~r[m].vac /\ r[m].ino = r[n].ino /\ Rank(r, m) < Rank(r, n)

Start ==
  /\ ~Busy /\ (~on \/ ops < Ops)
  /\ LET done == Arrived
         split == [n \in Names |->
           IF FixSplit /\ Second(done, n) THEN [done[n] EXCEPT !.ino = Fresh(H[n])] ELSE done[n]]
         has(i) == \E n \in Names : split[n].here /\ ~split[n].vac /\ split[n].ino = i
         after == [n \in Names |->
           IF ~split[n].here \/ n \in at \/ (split[n].vac /\ has(H[n])) THEN split[n]
           ELSE IF FixStale /\ split[n].ino # H[n] /\ has(H[n])
                THEN Mark(Fresh(4 + H[n]), TRUE) ELSE None]
     IN /\ row' = after
        /\ carried' = {split[n].ino : n \in {m \in Names :
             split[m].here /\ ~split[m].vac /\ split[m].ino \notin {0, H[m]}}}
             \ {H[n] : n \in {m \in Names : split[m].taken}}
  /\ on' = TRUE
  /\ ops' = IF on THEN ops + 1 ELSE ops
  /\ mem' = [t \in Tabs |-> Clean]
  /\ UNCHANGED <<at, tab, kept, reached, refused>>

Next ==
  \/ Start
  \/ \E t \in Tabs :
       \/ TakeM(t) \/ (\E b \in Names : TakeP(t, b))
       \/ MoveN(t) \/ MoveG(t) \/ MoveX(t) \/ MoveB(t) \/ MoveM(t) \/ DirM(t) \/ RemM(t) \/ RemF(t) \/ Stop(t)
       \/ DirP(t) \/ DirU(t)
       \/ \E rights, sent \in BOOLEAN :
            /\ rights => sent
            /\ DirH(t, "d", "e", rights, sent) \/ DirH(t, "e", "d", rights, sent)
       \/ DirB(t)
       \/ RemP(t, {"dp", "dx"})
       \/ \E n \in Names : Make(t, n) \/ RemP(t, {n}) \/ Look(t, n) \/ Sweep(t, n)
       \/ \E a, b \in Names : MoveP(t, a, b) \/ MoveH(t, a, b)

Spec == Init /\ [][Next]_vars

Unique == on /\ ~Renaming => \A t \in Tabs, a, b \in at : a # b => Shown(t, a) # Shown(t, b)
Kept == kept
NotReachMark == "mark" \notin reached
NotReachHome == "home" \notin reached
NotReachPair == "pair" \notin reached
====
