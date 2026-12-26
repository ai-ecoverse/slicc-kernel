---- MODULE UserNproc ----
(* A user's ceiling on programs that run at the same time, over all tabs on one root (#2912). A start
   under a ceiling is let through only while the user runs fewer programs than that in all tabs.

   One user with a ceiling, set in tab 1 while the tabs run. A program that runs as the user is a slot
   of a tab. A program that is counted holds a Web Lock of its own (place), which the browser frees
   when the tab goes away, so the count is the number of these locks.

   Shared     rec is the record in the metadata store. gen goes up with each change; 1 is no ceiling
              yet. since is the generation that brought the ceiling. admit is the lock per user.
              tab[t].mark is the generation in the lock that says what t has taken up, 0 when it
              holds none.
   Write      the page sets the ceiling: tab 1 puts it in the record, with the lock per user, once no
              tab runs an older kernel, which counts nothing (FixOlder).
   Tell       tab 1 tells the other tabs. A count that waits for a tab tells it again.
   Done       the ceiling is set once every tab has taken it up (FixAdopt). Fail takes it away again,
              and then it can be set once more.
   Read, Know, Mark
              a tab takes up the record, when it boots and when it is told: it reads it, knows of the
              ceiling, takes a place for each program of the user it already runs, and then raises its
              mark (FixRecount). It reads again until the record is the one it has marked (FixReread).
              A tab that boots starts programs only after that.
   Free       a start in a tab that knows of no ceiling: no lock, no count.
   Ask, Alone a start in one that does waits for the lock per user (FixAlone).
   Count      with that lock it waits until no tab is behind the ceiling (FixBehind) and until the
              places of the programs that ended in its own tab are free (FixRelease). Then it counts
              the places. At the ceiling the start fails with EAGAIN.
   Place, Run it takes its place, lets go of the lock, and runs.
   Exec       a second image takes over the program. It runs in the same place, which is free only when
              the last image has ended (FixImages): the first one stays until the second has ended.
   Switch     with Switches, a program of root becomes one of the user's. That isn't refused, but
              counted as any other. When it was past the ceiling the program is late: its next exec
              counts again (Again) and fails if that is still so.
   Crash      a tab ends at any step, and may boot again.
   Close      a kernel is terminated in a process that goes on (UserNproc.close). Its programs are killed
              and their places come free, but what it was doing goes on: a start leaves the lock per user
              when it notices (Quit), and a record that was being taken up is taken up to the end. A
              ceiling it was setting stays as it is in the record, as after a crash. The
              kernel gives back its mark (FixClose), and takes no other when that ends (FixLate). It
              also gives back the lock that says it is there (alive, LockService.close; FixAlive):
              with that and no mark it would look like an older kernel. It boots again after all that.

   Sure: a start is let through only while the user runs fewer than Limit programs. Counted: from Done
   on, each program of the user has a place, so every tab gets the same count. Under: from Done on no
   more run than Limit, or than ran already or were switched to the user. Honest: a start is refused
   only when Limit programs run, are about to, or have ended in another tab just now. Gone: a tab that
   ended or was closed holds no mark that others would wait for, and doesn't look like an older kernel.

   Left out: a ceiling that is changed: that is one transaction with the lock per user, and since stays.
   One that the page takes away goes as in Fail, without the wait. Two tabs that set a ceiling at the
   same time: the users lock keeps them apart (UserDb.serial). The time limits: a count that waits for a
   tab fails with EAGAIN after NPROC_WAIT_MS. A tab with an older kernel that opens later: its programs
   are never counted. Memory that runs out during a start, which begins it again. A place that a start
   takes when its kernel was closed meanwhile, and gives back at once.

   Bounds: two tabs, two programs in each (one with Switches), a ceiling that is set at most twice.

   Code (compared with this model; `npm run models -- --stamp UserNproc` after comparing again):
     src/kernel/user-nproc.ts UserNproc.close 2f7d757f
     src/kernel/lock-service.ts LockService.close 30bfdb68
     src/kernel/user-nproc.ts UserNproc.program 5bb86c30
     src/kernel/user-nproc.ts UserNproc.enter 881011da
     src/kernel/user-nproc.ts UserNproc.switching 6417f3d9
     src/kernel/user-nproc.ts UserNproc.entered 0d031781
     src/kernel/user-nproc.ts UserNproc.began cce019db
     src/kernel/user-nproc.ts UserNproc.failed 6d6cd30f
     src/kernel/user-nproc.ts UserNproc.ended 27b80ad6
     src/kernel/user-nproc.ts UserNproc.set 1c872d00
     src/kernel/user-nproc.ts UserNproc.needs 56a94400
     src/kernel/user-nproc.ts UserNproc.take e689799f
     src/kernel/user-nproc.ts UserNproc.counted 569e53d8
     src/kernel/user-nproc.ts UserNproc.everyTab 8d1e0464
     src/kernel/user-nproc.ts UserNproc.look 80a679f4
     src/kernel/user-nproc.ts UserNproc.hold 32096b91
     src/kernel/user-nproc.ts UserNproc.change 372cd96c
     src/kernel/user-nproc.ts UserNproc.joined da334bcd
     src/kernel/user-nproc.ts UserNproc.told 986a1309
     src/kernel/user-nproc.ts UserNproc.adopt c7ad7f66
     src/kernel/user-nproc.ts UserNproc.recount 840ef7da
     src/kernel/user-nproc.ts UserNproc.mark bb41e16c
     src/kernel/user-nproc.ts UserNproc.over 843b7c3f
     src/launcher.ts Launcher.start a64afc26
*)
EXTENDS Integers, FiniteSets

CONSTANTS Limit, PerTab, Older, Crashes, Switches, FixAlone, FixAdopt, FixOlder, FixReread, FixRecount,
          FixBehind, FixRelease, FixImages, FixClose, FixLate, FixAlive

Tabs == {1, 2}
Slots == 1..PerTab
Programs == Tabs \X Slots
None == <<0, 0>>

VARIABLES rec, set, tab, prog, place, admit, top, bad, unfair
vars == <<rec, set, tab, prog, place, admit, top, bad, unfair>>

Max(x, y) == IF x > y THEN x ELSE y

NewTab == [st |-> "boot", mark |-> 0, pc |-> "read", knows |-> FALSE, told |-> FALSE,
           gen |-> 0, on |-> FALSE, alive |-> TRUE]
NoProgram == [st |-> "none", images |-> 0, switch |-> FALSE, late |-> FALSE]

Init ==
  /\ rec = [on |-> FALSE, gen |-> 1, since |-> 0]
  /\ set = "no"
  /\ tab = [t \in Tabs |->
             IF t = 1 THEN [NewTab EXCEPT !.st = "up", !.mark = 1, !.pc = "idle"]
             ELSE IF Older THEN [NewTab EXCEPT !.st = "older", !.pc = "idle"] ELSE NewTab]
  /\ prog = [p \in Programs |-> NoProgram]
  /\ place = {}
  /\ admit = None
  /\ top = 0
  /\ bad = FALSE
  /\ unfair = FALSE

Lives(t) == tab[t].st # "dead"
Is(p, states) == prog[p].st \in states
Running == {p \in Programs : Is(p, {"runs"})}
Starting == {p \in Programs : Is(p, {"fits", "holds"})}
Behind == \E t \in Tabs : tab[t].mark > 0 /\ tab[t].mark < rec.since
OlderHere == \E t \in Tabs : tab[t].st = "older" \/ (tab[t].st = "dead" /\ tab[t].alive)

Write ==
  /\ set = "no" \/ (set = "failed" /\ rec.gen = 3)
  /\ tab[1].st = "up" /\ admit = None
  /\ FixOlder => ~OlderHere
  /\ rec' = [on |-> TRUE, gen |-> rec.gen + 1, since |-> rec.gen + 1]
  /\ set' = "written"
  /\ UNCHANGED <<tab, prog, place, admit, top, bad, unfair>>

ToldAll == [t \in Tabs |-> IF tab[t].st \in {"boot", "up"} THEN [tab[t] EXCEPT !.told = TRUE]
                           ELSE tab[t]]

Tell ==
  /\ set = "written" /\ Lives(1)
  /\ set' = "waits"
  /\ tab' = ToldAll
  /\ UNCHANGED <<rec, prog, place, admit, top, bad, unfair>>

Done ==
  /\ set = "waits"
  /\ FixAdopt => ~Behind
  /\ set' = "done"
  /\ top' = Max(Limit, Cardinality(Running \cup place))
  /\ UNCHANGED <<rec, tab, prog, place, admit, bad, unfair>>

Fail ==
  /\ set = "waits" /\ rec.gen = 2 /\ admit = None
  /\ set' = "failed"
  /\ rec' = [on |-> FALSE, gen |-> 3, since |-> 0]
  /\ tab' = ToldAll
  /\ UNCHANGED <<prog, place, admit, top, bad, unfair>>

Read(t) ==
  /\ tab[t].st \in {"boot", "up"}
  /\ tab[t].pc = "read" \/ (tab[t].pc = "idle" /\ tab[t].told)
  /\ tab' = [tab EXCEPT ![t] =
       IF rec.gen = @.mark THEN [@ EXCEPT !.pc = "idle", !.told = FALSE, !.st = "up"]
       ELSE [@ EXCEPT !.pc = "know", !.told = FALSE, !.gen = rec.gen, !.on = rec.on]]
  /\ UNCHANGED <<rec, set, prog, place, admit, top, bad, unfair>>

Mine(t) == {p \in Programs : p[1] = t}

Know(t) ==
  /\ tab[t].pc = "know"
  /\ tab' = [tab EXCEPT ![t].knows = @ \/ tab[t].on, ![t].pc = "recount"]
  /\ UNCHANGED <<rec, set, prog, place, admit, top, bad, unfair>>

Recount(t, p) ==
  /\ tab[t].pc = "recount" /\ tab[t].on
  /\ p \in (Mine(t) \cap Running) \ place
  /\ place' = place \cup {p}
  /\ UNCHANGED <<rec, set, tab, prog, admit, top, bad, unfair>>

Uncount(t) ==
  /\ tab[t].pc = "recount" /\ ~tab[t].on
  /\ place' = place \ (Mine(t) \cap Running)
  /\ tab' = [tab EXCEPT ![t].knows = FALSE, ![t].pc = "mark"]
  /\ UNCHANGED <<rec, set, prog, admit, top, bad, unfair>>

Mark(t) ==
  /\ tab[t].pc = "mark" \/ (tab[t].pc = "recount" /\ tab[t].on)
  /\ (FixRecount /\ tab[t].on) => (Mine(t) \cap Running) \subseteq place
  /\ tab' = IF tab[t].st = "dead"
            THEN [tab EXCEPT ![t].mark = IF FixLate THEN @ ELSE tab[t].gen, ![t].pc = "idle"]
            ELSE [tab EXCEPT ![t].mark = tab[t].gen, ![t].pc = IF FixReread THEN "read" ELSE "idle",
                             ![t].st = IF FixReread THEN @ ELSE "up"]
  /\ UNCHANGED <<rec, set, prog, place, admit, top, bad, unfair>>

Free(p) ==
  /\ prog[p].st = "none"
  /\ tab[p[1]].st = "older" \/ (tab[p[1]].st = "up" /\ ~tab[p[1]].knows)
  /\ prog' = [prog EXCEPT ![p] = [@ EXCEPT !.st = "runs", !.images = 1]]
  /\ UNCHANGED <<rec, set, tab, place, admit, top, bad, unfair>>

Ask(p, switch) ==
  /\ prog[p].st = "none" /\ tab[p[1]].st = "up" /\ tab[p[1]].knows
  /\ prog' = [prog EXCEPT ![p] = [@ EXCEPT !.st = "asks", !.switch = switch]]
  /\ UNCHANGED <<rec, set, tab, place, admit, top, bad, unfair>>

Alone(p) ==
  /\ prog[p].st = "asks"
  /\ FixAlone => admit = None
  /\ admit' = IF FixAlone THEN p ELSE admit
  /\ prog' = [prog EXCEPT ![p].st = "alone"]
  /\ UNCHANGED <<rec, set, tab, place, top, bad, unfair>>

LetGo(p) == admit' = IF admit = p THEN None ELSE admit
MayCount(p) ==
  /\ FixBehind => ~Behind
  /\ FixRelease => \A q \in Mine(p[1]) : prog[q].st # "ended"

Count(p) ==
  /\ prog[p].st = "alone" /\ rec.on /\ MayCount(p)
  /\ LET full == Cardinality(place) >= Limit
         real == Running \cup Starting \cup {q \in Programs \ Mine(p[1]) : prog[q].st = "ended"}
     IN IF full /\ ~prog[p].switch
        THEN /\ prog' = [prog EXCEPT ![p] = NoProgram]
             /\ unfair' = (unfair \/ Cardinality(real) < Limit)
             /\ LetGo(p)
        ELSE /\ prog' = [prog EXCEPT ![p] = [@ EXCEPT !.st = "fits", !.late = full]]
             /\ UNCHANGED <<unfair, admit>>
  /\ UNCHANGED <<rec, set, tab, place, top, bad>>

Waits(p) ==
  /\ prog[p].st = "alone" /\ rec.on /\ FixBehind /\ Behind
  /\ tab' = ToldAll
  /\ UNCHANGED <<rec, set, prog, place, admit, top, bad, unfair>>

Lifted(p) ==
  /\ prog[p].st = "alone" /\ ~rec.on
  /\ prog' = [prog EXCEPT ![p] = NoProgram]
  /\ tab' = [tab EXCEPT ![p[1]].told = TRUE]
  /\ LetGo(p)
  /\ UNCHANGED <<rec, set, place, top, bad, unfair>>

Place(p) ==
  /\ prog[p].st = "fits"
  /\ place' = place \cup {p}
  /\ prog' = [prog EXCEPT ![p].st = "holds"]
  /\ LetGo(p)
  /\ bad' = (bad \/ (~prog[p].switch /\ Cardinality((Running \cup Starting) \ {p}) >= Limit))
  /\ top' = IF prog[p].switch THEN Max(top, Cardinality(place) + 1) ELSE top
  /\ UNCHANGED <<rec, set, tab, unfair>>

Run(p) ==
  /\ prog[p].st = "holds"
  /\ prog' = [prog EXCEPT ![p] = [@ EXCEPT !.st = "runs", !.images = 1, !.switch = FALSE]]
  /\ UNCHANGED <<rec, set, tab, place, admit, top, bad, unfair>>

Exec(p) ==
  /\ prog[p].st = "runs" /\ prog[p].images = 1 /\ ~prog[p].late
  /\ prog' = [prog EXCEPT ![p].images = 2]
  /\ UNCHANGED <<rec, set, tab, place, admit, top, bad, unfair>>

Again(p) ==
  /\ prog[p].st = "runs" /\ prog[p].images = 1 /\ prog[p].late
  /\ admit = None
  /\ rec.on /\ MayCount(p)
  /\ prog' = IF Cardinality(place) - 1 >= Limit THEN prog
             ELSE [prog EXCEPT ![p] = [@ EXCEPT !.images = 2, !.late = FALSE]]
  /\ UNCHANGED <<rec, set, tab, place, admit, top, bad, unfair>>

ImageEnds(p) ==
  /\ prog[p].st = "runs"
  /\ IF prog[p].images = 2
     THEN /\ prog' = [prog EXCEPT ![p].images = 1]
          /\ place' = IF FixImages THEN place ELSE place \ {p}
     ELSE /\ prog' = [prog EXCEPT ![p] = IF p \in place THEN [NoProgram EXCEPT !.st = "ended"]
                                         ELSE NoProgram]
          /\ UNCHANGED place
  /\ UNCHANGED <<rec, set, tab, admit, top, bad, unfair>>

Release(p) ==
  /\ prog[p].st = "ended"
  /\ place' = place \ {p}
  /\ prog' = [prog EXCEPT ![p] = NoProgram]
  /\ UNCHANGED <<rec, set, tab, admit, top, bad, unfair>>

Crash(t) ==
  /\ Crashes /\ Lives(t)
  /\ tab' = [tab EXCEPT ![t] = [NewTab EXCEPT !.st = "dead", !.pc = "idle", !.alive = FALSE]]
  /\ prog' = [p \in Programs |-> IF p[1] = t THEN NoProgram ELSE prog[p]]
  /\ place' = place \ Mine(t)
  /\ admit' = IF admit[1] = t THEN None ELSE admit
  /\ set' = IF t = 1 /\ set \in {"no", "written", "waits"} THEN "crashed" ELSE set
  /\ UNCHANGED <<rec, top, bad, unfair>>

Close(t) ==
  /\ Crashes /\ tab[t].st \in {"boot", "up"}
  /\ tab' = [tab EXCEPT ![t] = [@ EXCEPT !.st = "dead", !.told = FALSE, !.alive = ~FixAlive,
                                         !.mark = IF FixClose THEN 0 ELSE @,
                                         !.pc = IF @ = "read" THEN "idle" ELSE @]]
  /\ prog' = [p \in Programs |-> IF p[1] # t THEN prog[p]
                                 ELSE IF admit = p THEN [NoProgram EXCEPT !.st = "quits"]
                                 ELSE NoProgram]
  /\ place' = place \ Mine(t)
  /\ set' = IF t = 1 /\ set \in {"no", "written", "waits"} THEN "crashed" ELSE set
  /\ UNCHANGED <<rec, admit, top, bad, unfair>>

Quit(p) ==
  /\ prog[p].st = "quits"
  /\ prog' = [prog EXCEPT ![p] = NoProgram]
  /\ LetGo(p)
  /\ UNCHANGED <<rec, set, tab, place, top, bad, unfair>>

Reboot(t) ==
  /\ tab[t].st = "dead" /\ tab[t].pc = "idle"
  /\ \A p \in Mine(t) : prog[p].st # "quits"
  /\ tab' = [tab EXCEPT ![t] = NewTab]
  /\ UNCHANGED <<rec, set, prog, place, admit, top, bad, unfair>>

Next ==
  \/ Write \/ Tell \/ Done \/ Fail
  \/ \E t \in Tabs : Read(t) \/ Know(t) \/ Uncount(t) \/ Mark(t) \/ Crash(t) \/ Close(t)
                    \/ Reboot(t)
  \/ \E t \in Tabs, p \in Programs : Recount(t, p)
  \/ \E p \in Programs :
       \/ Free(p) \/ Ask(p, FALSE) \/ (Switches /\ Ask(p, TRUE)) \/ Alone(p) \/ Count(p) \/ Waits(p)
       \/ Lifted(p) \/ Place(p) \/ Run(p) \/ Exec(p) \/ Again(p) \/ ImageEnds(p) \/ Release(p)
       \/ Quit(p)

Spec == Init /\ [][Next]_vars

Sure == ~bad
Counted == set = "done" => Running \subseteq place
Under == set = "done" => Cardinality(Running) <= top
Honest == ~unfair
Gone == \A t \in Tabs : tab[t].st = "dead" => tab[t].mark = 0 /\ ~tab[t].alive

NotReachRefused == ~(set = "done" /\ Cardinality(Running) = 2 /\ \E p \in Programs : prog[p].st = "alone")
NotReachAhead == ~(set = "done" /\ top > Limit)
NotReachCrashed == ~(set = "crashed" /\ rec.on /\ tab[1].st = "up" /\ tab[1].knows
                     /\ tab[2].st = "up" /\ ~tab[2].knows /\ prog[<<1, 1>>].st = "alone")
NotReachLater == ~(set = "done" /\ tab[2].st = "boot" /\ tab[2].mark = 1)
NotReachClosing == ~(tab[2].st = "dead" /\ tab[2].pc = "mark" /\ set = "failed")
NotReachQuits == ~(set = "waits" /\ tab[2].st = "dead" /\ \E p \in Programs : prog[p].st = "quits")
NotReachLate == ~(set = "done" /\ \E p \in Programs : prog[p].st = "runs" /\ prog[p].late)
====
