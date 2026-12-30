---- MODULE HostfsLending ----
(* A program writes a read-only file in a linked folder (hostfs, #2906, #2982). The host refuses the
   open, so the kernel gives the owner write permission, opens, and puts the old mode back when the
   write ends. Meanwhile programs, another tab or someone on the computer change or rename the file.

   Two tabs on one root each mount the folder themselves (openHostfs), so each has its own Lending:
   its queue and its restores don't know the other tab's. They meet only at the host. The file F is
   at f and read-only, another file G is at g. A mode is its other bits (b) and owner-write (w).
   want is the mode last given on purpose. Every step below is at most one call to the host.

   Open       the open without a turn. A refused one waits for the turn of the name.
   Again      in the turn, with a mode of this tab still to be put back: try the open once more.
   Look       stat. A file its owner may write is only opened (Other), and nothing is put back.
              FixReal: without it, the kernel takes the mode another tab lent for the real one.
   LendIt     setattr with owner-write. Reopen: the open, whose answer says which mode was lent.
   Undo       the open was refused: put the mode back, then start again (Refused), at most Rounds
              times in all. After that the program gets the host's error. Leave: the file is gone.
   Release    the write is over. Settle: with the turn, unless a chmod or another writer took over.
              FixRequeue: if a rename moved the file while it waited, it waits for the new name.
   Check      stat (putBack). Another file or another mode than the lent one is left alone (FixCheck).
   Back       setattr with the old mode. FixLast: only then the restore is forgotten.
   Chmod      by a program of a tab, in the turn (FixTurn), and then nothing is put back
              (FixForget), or on the computer, which knows no turns.
   Move, Moved  a rename at the host, and the tab hearing of it: the restore moves too (FixMove).
              The turn covers both names.
   Shown      what stat says in a tab: the old mode while the file has the lent one. FixShown: the
              file is known by its inode number, so also between Move and Moved.
   Ends       a tab ends at any step.

   Kept: when all writes are over, every file has the mode last given to it. Real: a tab never
   keeps a mode with owner-write to put back. Allowed: no write is refused. Shows: stat never shows
   an owner-write that is only lent. OnlyWrite: whatever is wrong, it is only that owner-write.

   Limits, each with a Broken configuration that shows it:
   Gap        a change from outside this tab is lost when it lands between a look and the setattr
              after it, or before the open that follows, at the start and at the end of a write.
   Same       a change from outside to exactly the lent mode can't be told from the lending and is
              undone.
   Away       after a rename from outside, the file keeps owner-write under its new name.
   Crash      a tab that ends while it lends leaves owner-write, and nobody repairs it: the next
              write takes that for the real mode. Nothing else is wrong then (HostfsLendingCrash).
   Shown      another tab's stat shows the lent mode, so its chmod g+w keeps owner-write.
   Rounds     with two writers in the other tab, or changes from outside, every round can meet one.
              The program then gets the host's error, as for a file it really may not write.

   Bounds: Changes chmods and renames, one write for each writer, one folder. Left out: a cut
   (setattr with size), whose lent mode the host doesn't tell, so its end is a Back without Check;
   renames of the folder above, which move the restores of all files in it the same way; a host
   that goes away or is granted again; one without inode numbers; and the order of the turns,
   which is first come, first served in the code and any order here.

   Code (compared with this model; `npm run models -- --stamp HostfsLending` after comparing again):
     src/mount/hostfs.ts lentMode 77ff3199
     src/mount/hostfs.ts putBack 649a867b
     src/mount/hostfs.ts holds 17ab3dc9
     src/mount/hostfs.ts Lending.inTurn c5c96952
     src/mount/hostfs.ts Lending.write 43480c10
     src/mount/hostfs.ts Lending.lend 9e8a35d4
     src/mount/hostfs.ts Lending.lendOnce 2b8ddab2
     src/mount/hostfs.ts Lending.settle f2d3a86c
     src/mount/hostfs.ts Lending.rename e772d8d0
     src/mount/hostfs.ts Lending.chmod f17ecf60
     src/mount/hostfs.ts Lending.shown ae264813
     src/mount/hostfs.ts openAs 8d07e799
*)
EXTENDS Naturals

CONSTANTS First, Second, Changes,
          FixTurn, FixForget, FixCheck, FixMove, FixRequeue, FixReal,
          FixLast, FixShown, Rounds,
          Gap, Same, Away, Crash

Writers == First \cup Second
Tabs == {"a", "b"}
Tab(w) == IF w \in First THEN "a" ELSE "b"
Names == {"f", "g"}
Files == {"F", "G"}
Mode(b, w) == [b |-> b, w |-> w]
NoMode == Mode(0, FALSE)
Modes == {Mode(b, w) : b \in 1..3, w \in BOOLEAN}
Chosen == {Mode(1, TRUE), Mode(2, FALSE), Mode(2, TRUE)}
Lend(m) == Mode(m.b, TRUE)
NoRec == [path |-> "f", file |-> "none", mode |-> NoMode, lent |-> NoMode]

VARIABLES at, mode, want, pc, name, rec, owner, turn, moving, alive, changes, ended, round
vars == <<at, mode, want, pc, name, rec, owner, turn, moving, alive, changes, ended, round>>
host == <<at, mode, want>>

Init ==
  /\ at = [n \in Names |-> IF n = "f" THEN "F" ELSE "G"]
  /\ mode = [x \in Files |-> IF x = "F" THEN Mode(1, FALSE) ELSE Mode(3, FALSE)]
  /\ want = mode
  /\ pc = [w \in Writers |-> "open"] /\ name = [w \in Writers |-> "f"]
  /\ rec = [w \in Writers |-> NoRec]
  /\ owner = [t \in Tabs |-> [n \in Names |-> "none"]]
  /\ turn = [t \in Tabs |-> [n \in Names |-> "free"]]
  /\ moving = [t \in Tabs |-> "no"]
  /\ alive = [t \in Tabs |-> TRUE] /\ changes = 0
  /\ ended = [w \in Writers |-> "no"] /\ round = [w \in Writers |-> 1]

Answer(n) == IF at[n] = "none" THEN "gone" ELSE IF mode[at[n]].w THEN "ok" ELSE "refused"
Go(w, p) == pc' = [pc EXCEPT ![w] = p]
End(w, how) == Go(w, "end") /\ ended' = [ended EXCEPT ![w] = how]
Free(w) == turn' = [turn EXCEPT ![Tab(w)][name[w]] = "free"]
Own(w, n, x) == owner' = [owner EXCEPT ![Tab(w)][n] = x]

Refused(w) ==
  IF round[w] < Rounds
  THEN /\ round' = [round EXCEPT ![w] = @ + 1]
       /\ Go(w, IF owner'[Tab(w)]["f"] # "none" THEN "again" ELSE "look")
       /\ UNCHANGED <<turn, ended>>
  ELSE End(w, "refused") /\ Free(w) /\ UNCHANGED round

Open(w) ==
  /\ pc[w] = "open"
  /\ CASE Answer("f") = "ok" -> Go(w, "writing") /\ UNCHANGED ended
       [] Answer("f") = "gone" -> End(w, "gone")
       [] OTHER -> Go(w, "turn") /\ UNCHANGED ended
  /\ UNCHANGED <<host, name, rec, owner, turn, moving, alive, changes, round>>

Turn(w) ==
  /\ pc[w] = "turn" /\ turn[Tab(w)]["f"] = "free"
  /\ turn' = [turn EXCEPT ![Tab(w)]["f"] = w] /\ name' = [name EXCEPT ![w] = "f"]
  /\ Go(w, IF owner[Tab(w)]["f"] # "none" THEN "again" ELSE "look")
  /\ UNCHANGED <<host, rec, owner, moving, alive, changes, ended, round>>

Again(w) ==
  /\ pc[w] = "again"
  /\ CASE Answer("f") = "ok" -> Go(w, "writing") /\ Free(w) /\ UNCHANGED ended
       [] Answer("f") = "gone" -> End(w, "gone") /\ Free(w)
       [] OTHER -> Go(w, "look") /\ UNCHANGED <<turn, ended>>
  /\ UNCHANGED <<host, name, rec, owner, moving, alive, changes, round>>

Look(w) ==
  /\ pc[w] = "look"
  /\ IF at["f"] = "none"
     THEN End(w, "gone") /\ Free(w) /\ UNCHANGED <<rec, owner>>
     ELSE IF mode[at["f"]].w /\ FixReal
     THEN Go(w, "other") /\ UNCHANGED <<rec, owner, turn, ended>>
     ELSE /\ rec' = [rec EXCEPT ![w] = [path |-> "f", file |-> at["f"],
                                        mode |-> mode[at["f"]], lent |-> NoMode]]
          /\ Own(w, "f", w) /\ Go(w, "lend") /\ UNCHANGED <<turn, ended>>
  /\ UNCHANGED <<host, name, moving, alive, changes, round>>

Other(w) ==
  /\ pc[w] = "other" /\ UNCHANGED owner
  /\ CASE Answer("f") = "ok" -> Go(w, "writing") /\ Free(w) /\ UNCHANGED <<ended, round>>
       [] Answer("f") = "gone" -> End(w, "gone") /\ Free(w) /\ UNCHANGED round
       [] OTHER -> Refused(w)
  /\ UNCHANGED <<host, name, rec, moving, alive, changes>>

LendIt(w) ==
  /\ pc[w] = "lend"
  /\ IF at["f"] = "none" THEN Go(w, "leave") /\ UNCHANGED mode
     ELSE Go(w, "reopen") /\ mode' = [mode EXCEPT ![at["f"]] = Lend(rec[w].mode)]
  /\ UNCHANGED <<at, want, name, rec, owner, turn, moving, alive, changes, ended, round>>

Reopen(w) ==
  /\ pc[w] = "reopen"
  /\ IF Answer("f") = "ok"
     THEN /\ rec' = [rec EXCEPT ![w].lent = mode[at["f"]]] /\ Go(w, "writing") /\ Free(w)
          /\ UNCHANGED owner
     ELSE Go(w, IF Answer("f") = "gone" THEN "leave" ELSE "undo") /\ UNCHANGED <<rec, turn, owner>>
  /\ UNCHANGED <<host, name, moving, alive, changes, ended, round>>

Undo(w) ==
  /\ pc[w] \in {"undo", "leave"}
  /\ mode' = IF at["f"] = "none" THEN mode ELSE [mode EXCEPT ![at["f"]] = rec[w].mode]
  /\ Own(w, "f", "none")
  /\ IF pc[w] = "undo" THEN Refused(w) ELSE End(w, "gone") /\ Free(w) /\ UNCHANGED round
  /\ UNCHANGED <<at, want, name, rec, moving, alive, changes>>

Release(w) ==
  /\ pc[w] = "writing"
  /\ IF rec[w].lent = NoMode THEN End(w, "written") /\ UNCHANGED name
     ELSE Go(w, "settle") /\ name' = [name EXCEPT ![w] = rec[w].path] /\ UNCHANGED ended
  /\ UNCHANGED <<host, rec, owner, turn, moving, alive, changes, round>>

Settle(w) ==
  LET t == Tab(w) p == rec[w].path IN
  /\ pc[w] = "settle" /\ turn[t][name[w]] = "free"
  /\ IF owner[t][p] # w
     THEN End(w, "written") /\ UNCHANGED <<name, owner, turn>>
     ELSE IF p # name[w] /\ FixRequeue
     THEN name' = [name EXCEPT ![w] = p] /\ UNCHANGED <<pc, owner, turn, ended>>
     ELSE /\ turn' = [turn EXCEPT ![t][name[w]] = w]
          /\ IF FixLast THEN UNCHANGED owner ELSE Own(w, p, "none")
          /\ Go(w, IF FixCheck THEN "check" ELSE "back") /\ UNCHANGED <<name, ended>>
  /\ UNCHANGED <<host, rec, moving, alive, changes, round>>

Check(w) ==
  LET p == rec[w].path IN
  /\ pc[w] = "check"
  /\ IF at[p] = rec[w].file /\ mode[at[p]] = rec[w].lent
     THEN Go(w, "back") /\ UNCHANGED <<owner, turn, ended>>
     ELSE End(w, "written") /\ Free(w) /\ Own(w, p, "none")
  /\ UNCHANGED <<host, name, rec, moving, alive, changes, round>>

Back(w) ==
  LET p == rec[w].path IN
  /\ pc[w] = "back"
  /\ mode' = IF at[p] = "none" THEN mode ELSE [mode EXCEPT ![at[p]] = rec[w].mode]
  /\ End(w, "written") /\ Free(w) /\ Own(w, p, "none")
  /\ UNCHANGED <<at, want, name, rec, moving, alive, changes, round>>

Outside(t) == {w \in Writers : t = "computer" \/ Tab(w) # t}
InGap(t, n) == \E w \in Outside(t) : pc[w] \in {"lend", "reopen", "undo", "leave", "back"} /\ rec[w].path = n
Lent(w) == rec[w].lent # NoMode /\ pc[w] \in {"writing", "settle", "check"}
May(t) == changes < Changes /\ (IF t = "computer" THEN TRUE ELSE alive[t])

Chmod(t, n, m) ==
  /\ May(t) /\ at[n] # "none" /\ (Gap \/ ~InGap(t, n))
  /\ Same \/ ~\E w \in Outside(t) : Lent(w) /\ rec[w].file = at[n] /\ rec[w].lent = m
  /\ IF t = "computer" \/ ~FixTurn THEN TRUE ELSE turn[t][n] = "free"
  /\ mode' = [mode EXCEPT ![at[n]] = m] /\ want' = [want EXCEPT ![at[n]] = m]
  /\ owner' = IF t # "computer" /\ FixForget THEN [owner EXCEPT ![t][n] = "none"] ELSE owner
  /\ changes' = changes + 1
  /\ UNCHANGED <<at, pc, name, rec, turn, moving, alive, ended, round>>

To(n) == IF n = "f" THEN "g" ELSE "f"

Move(t, n) ==
  /\ May(t) /\ at[n] # "none"
  /\ Gap \/ (~InGap(t, n) /\ ~InGap(t, To(n)))
  /\ Away \/ ~\E w \in Outside(t) : Lent(w) /\ rec[w].file = at[n]
  /\ at' = [at EXCEPT ![To(n)] = at[n], ![n] = "none"]
  /\ changes' = changes + 1
  /\ IF t = "computer" THEN UNCHANGED <<moving, turn>>
     ELSE /\ moving[t] = "no" /\ moving' = [moving EXCEPT ![t] = n]
          /\ IF FixTurn
             THEN /\ \A x \in Names : turn[t][x] = "free"
                  /\ turn' = [turn EXCEPT ![t] = [x \in Names |-> "move"]]
             ELSE UNCHANGED turn
  /\ UNCHANGED <<mode, want, pc, name, rec, owner, alive, ended, round>>

Moved(t) ==
  LET n == moving[t] w == owner[t][n] IN
  /\ n # "no" /\ moving' = [moving EXCEPT ![t] = "no"]
  /\ turn' = IF FixTurn THEN [turn EXCEPT ![t] = [x \in Names |-> "free"]] ELSE turn
  /\ IF FixMove
     THEN /\ owner' = [owner EXCEPT ![t][To(n)] = w, ![t][n] = "none"]
          /\ rec' = IF w = "none" THEN rec ELSE [rec EXCEPT ![w].path = To(n)]
     ELSE UNCHANGED <<owner, rec>>
  /\ UNCHANGED <<host, pc, name, alive, changes, ended, round>>

Ends(t) ==
  /\ Crash /\ alive[t] /\ alive' = [alive EXCEPT ![t] = FALSE]
  /\ pc' = [w \in Writers |-> IF Tab(w) = t THEN "end" ELSE pc[w]]
  /\ owner' = [owner EXCEPT ![t] = [n \in Names |-> "none"]]
  /\ turn' = [turn EXCEPT ![t] = [n \in Names |-> "free"]]
  /\ moving' = [moving EXCEPT ![t] = "no"]
  /\ UNCHANGED <<host, name, rec, changes, ended, round>>

Next ==
  \/ \E w \in Writers : \/ Open(w) \/ Turn(w) \/ Again(w) \/ Look(w) \/ Other(w) \/ LendIt(w)
                        \/ Reopen(w) \/ Undo(w) \/ Release(w) \/ Settle(w) \/ Check(w) \/ Back(w)
  \/ \E t \in Tabs \cup {"computer"}, n \in Names :
       Move(t, n) \/ \E m \in Chosen : Chmod(t, n, m)
  \/ \E t \in Tabs : Moved(t) \/ Ends(t)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ \A x \in Files : mode[x] \in Modes /\ want[x] \in Modes
  /\ \A n \in Names : at[n] \in Files \cup {"none"}
  /\ changes \in 0..Changes

Quiet == (\A w \in Writers : pc[w] = "end") /\ (\A t \in Tabs : moving[t] = "no")
Here == {at[n] : n \in Names} \ {"none"}
Kept == Quiet => \A x \in Here : mode[x] = want[x]
OnlyWrite == Quiet => \A x \in Here : mode[x] = want[x] \/ mode[x] = Lend(want[x])
Real == \A w \in Writers : pc[w] # "end" /\ rec[w].file # "none" => ~rec[w].mode.w
Allowed == \A w \in Writers : ended[w] # "refused"
Shown(t, n) ==
  LET x == at[n]
      kept == {w \in Writers : /\ Tab(w) = t /\ owner[t][rec[w].path] = w /\ rec[w].file = x
                               /\ FixShown \/ rec[w].path = n
                               /\ rec[w].lent = NoMode \/ rec[w].lent = mode[x]}
  IN IF kept = {} THEN mode[x] ELSE rec[CHOOSE w \in kept : TRUE].mode
Shows == \A t \in {Tab(w) : w \in Writers}, n \in Names : alive[t] /\ at[n] # "none" => (Shown(t, n).w => want[at[n]].w)

NotReachBoth == ~\A w \in Writers : Lent(w)
NotReachRetried == ~\E w \in Writers : ended[w] = "written" /\ round[w] > 1
NotReachFollowed == ~\E w \in Writers : pc[w] = "back" /\ rec[w].path = "g"
====
