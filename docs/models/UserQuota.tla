---- MODULE UserQuota ----
(* A user's byte ceiling over all tabs on one OPFS root (#2860). The files of the user never hold more
   than the ceiling, a write that would pass it is refused, and space that was given back can be used.

   One user u with a ceiling, set while the tabs run. Two files: a is u's, b is root's and may be
   given to u. A write adds one cell. Each tab runs one operation at a time.

   Shared     rec is the record in the metadata store: every step on it is one read and write
              transaction (Quotas.tx). used is the count, known says there is one. over and under
              are numbers that go up when the count may be too high or too low; atOver and atUnder
              are what they were when the last count began. tabs are the tabs that changed something
              since they were last found gone.
              shared and excl are the lock over all files with a ceiling, flock the lock per file.
   Set        the page puts the ceiling in the record, then counts.
   Begin      an operation looks up the file's owner. If its tab knows of no ceiling for that owner,
              the write is loose: no lock, no count.
   Lock       else it takes the lock shared, then the file's, and looks at the owner again
              (Quotas.alone).
   Reserve    a write adds its bytes to the count before it changes the file, in the transaction
              that compares the count with the ceiling (FixReserve). Without a sure count it lets go
              of both locks and counts first.
   Land       the bytes are in the file.
   Cut        makes the file empty, then takes its bytes off the count (Settle).
   Wipe       puts its tab in tabs, removes files without looking at each (rm -r), and raises over.
   Give       root gives b to u: reserves its size, and raises under (FixGiven), since a loose write
              that began before may still land.
   Move       renames a file from one directory to the other, with the lock shared (FixMove). The new
              name gets the owner of the file first (handFile), after the size of a file that is
              replaced was taken for the owner it had (Quotas.removing).
   Carry      moves the directory of a, which is u's, into one whose owner isn't u, by copying, once.
              The record in the journal (mv.j) says that nothing has moved yet (Intend, "unmoved";
              FixUnmoved), and then the tab waits until no other tab is busy near a (Ack). With the
              lock shared (Take) it says that files are moving (Start, "half"). From Hide until Show
              a scan doesn't see a as u's. Retire takes the record away. While there is one, new
              operations on a wait. A tab that knew of no ceiling writes "half" at once.
   Replay     when the tab that carries is gone, another tab starts over from the record (RStart ..
              RRetire) and raises under (RMark). It takes the lock shared to turn "unmoved" into
              "half" (FixReplay), so no scan is running then.
   Count      starts a new generation when there is no count or under was raised (Bump), waits until
              every tab that is there has taken it up (Adopt; FixAdopt), which a tab does once its
              loose writes have ended, takes the lock alone (FixSteady), adds up one directory after
              the other (Scan1, Scan2), and stores the sum. It drops the tabs that were gone when it
              began, not those that went since (FixPrune): they may have removed files it counted.
              An exclusive lock is only taken when it is free at once, so nobody waits behind it.
              It doesn't scan while a record says "half" (FixHalf).
   Crash      a tab ends at any step. Its locks are free, its reservation stays in the count. A
              refusal therefore counts again first when such a tab is in tabs (FixDead).

   Under: from the end of Set the files of u hold no more than top, which is Limit or what they held
   already, unless a loose write landed in b while or after it was given to u. Later: no write with a
   lock is let through while the files of u and its own byte are above Limit, not even after such a
   loose write. Honest: a write is refused only if it doesn't fit with what is stored, what other
   writes have reserved and what a removal that hasn't ended yet still has to give back. Free: a tab
   that is about to carry never waits for a write that waits for a count that waits for that carry.

   Left out: a file whose move a start with no other tab finishes or undoes (finishArrivals), which
   raises under as a replay does. A tab with an older kernel: setting a ceiling fails while one is there,
   and while one is there later every write counts first (Quotas.older). Its own writes aren't held
   back. Also a write that fails (its bytes are measured again), and a store that refuses to raise under after a
   replay, or refuses the mark of a removal or of the first tab (Quotas.missed): then each tab raises
   under before it next reserves or answers quota() (Quotas.remark), so it counts again. A first tab
   that finds no count writes no mark, since a write counts first then anyway. The
   time after which a count that waits gives up with EBUSY (Quotas.countFor). A second user: a count leaves out
   only the users whose files are moving, and raises over for them. Files that are being moved into a
   directory of u's but aren't u's: until the replay has ended a scan can count them as u's.
   A browser can cut a listing short while another tab removes a file next to it, so a scan lists a
   directory until a pass finds nothing new (OpfsFs.everyChild). Here a scan sees every file.

   Bounds: two tabs, two files, one Set, one Carry, Ops operations per tab.

   Code (compared with this model; `npm run models -- --stamp UserQuota` after comparing again):
     src/fs/quota.ts Quotas.set 47ce503c
     src/fs/quota.ts Quotas.resize 7c607202
     src/fs/quota.ts Quotas.removing 44505c4f
     src/fs/quota.ts Quotas.wiping fea137f0
     src/fs/quota.ts Quotas.give 2b4192a9
     src/fs/quota.ts Quotas.moving cd0b81e2
     src/fs/quota.ts Quotas.alone ec5d9c14
     src/fs/quota.ts Quotas.resized 57c2e7b8
     src/fs/quota.ts Quotas.reserve 3fc158e0
     src/fs/quota.ts Quotas.settle 6e323c41
     src/fs/quota.ts Quotas.doubt d778a01a
     src/fs/quota.ts Quotas.doubtful dcd84fe9
     src/fs/quota.ts Quotas.join 77f165a2
     src/fs/quota.ts Quotas.adopt 4ad3eff1
     src/fs/quota.ts Quotas.countFor 0ac8b769
     src/fs/quota.ts Quotas.counted dc979a3d
     src/fs/quota.ts Quotas.adoptedBy e73639d6
     src/fs/quota.ts Quotas.countedAlone cfc8ad07
     src/fs/opfs.ts OpfsFs.halfMoved 38d56388
     src/fs/opfs.ts OpfsFs.moves c4516d95
     src/fs/opfs.ts OpfsFs.moveTo 1663f574
     src/fs/opfs.ts OpfsFs.peerMoved 30e0669e
     src/fs/opfs.ts OpfsFs.replayWithLock 5362b0b7
     src/fs/opfs.ts OpfsFs.finishRename ff3f0aa4
     src/fs/opfs.ts OpfsFs.everyChild fc0ba49e
     src/fs/opfs.ts OpfsFs.storedBy 5926e2d2
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Limit, Ops, Crashes, FixReserve, FixAdopt, FixSteady, FixGiven, FixDead, FixMove, FixPrune,
          FixHalf, FixUnmoved, FixReplay

Tabs == {1, 2}
Files == {"a", "b"}

VARIABLES size, owner, place, rec, tab, shared, excl, flock, set, top, raced, bad, wrong, mv

vars == <<size, owner, place, rec, tab, shared, excl, flock, set, top, raced, bad, wrong, mv>>

Max(x, y) == IF x > y THEN x ELSE y
Minus(x, y) == IF x > y THEN x - y ELSE 0
Of(sizes, owners, f) == IF owners[f] = "u" THEN sizes[f] ELSE 0
Total(sizes, owners) == Of(sizes, owners, "a") + Of(sizes, owners, "b")

Alive == {t \in Tabs : tab[t].pc # "dead"}
Reserved(t) ==
  CASE tab[t].pc = "land" -> 1
    [] tab[t].pc = "giving" -> size[tab[t].f]
    [] tab[t].pc \in {"settle", "wiped"} -> tab[t].was
    [] OTHER -> 0
Pending == Reserved(1) + Reserved(2)

SureUnder == rec.known /\ rec.under = rec.atUnder
SureOver == rec.over = rec.atOver /\ (FixDead => rec.tabs \subseteq Alive)

Init ==
  /\ size = [a |-> 1, b |-> 1]
  /\ owner = [a |-> "u", b |-> "root"]
  /\ place = [a |-> 1, b |-> 2]
  /\ rec = [on |-> FALSE, gen |-> 0, used |-> 0, known |-> FALSE, over |-> 0, under |-> 0,
            atOver |-> 0, atUnder |-> 0, tabs |-> {}]
  /\ tab = [t \in Tabs |-> [pc |-> "idle", op |-> "none", f |-> "a", gen |-> 0, lim |-> FALSE,
                            left |-> Ops, was |-> 0, sum |-> 0, there |-> {},
                            o |-> 0, u |-> 0]]
  /\ shared = {}
  /\ excl = 0
  /\ flock = [f \in Files |-> 0]
  /\ set = "no"
  /\ top = 0
  /\ raced = FALSE
  /\ bad = FALSE
  /\ wrong = FALSE
  /\ mv = [j |-> "none", by |-> 0, hid |-> FALSE, shown |-> FALSE, rp |-> "none", used |-> FALSE]

Merge(new, old) == [x \in DOMAIN old |-> IF x \in DOMAIN new THEN new[x] ELSE old[x]]
Step(t, change) == tab' = [tab EXCEPT ![t] = Merge(change, @)]

Unlock(t) ==
  /\ shared' = shared \ {t}
  /\ flock' = [f \in Files |-> IF flock[f] = t THEN 0 ELSE flock[f]]

End(t) == Step(t, [pc |-> "idle", op |-> "none"])

Set ==
  /\ set = "no"
  /\ tab[1].pc = "idle"
  /\ set' = "setting"
  /\ rec' = [rec EXCEPT !.on = TRUE, !.known = FALSE, !.under = @ + 1]
  /\ Step(1, [pc |-> "bump", op |-> "set"])
  /\ UNCHANGED <<size, owner, place, shared, excl, flock, raced, bad, wrong, top>>

Metered(t, f) == tab[t].lim /\ owner[f] = "u"

Begin(t) ==
  /\ tab[t].pc = "idle"
  /\ tab[t].left > 0
  /\ \E op \in {"write", "cut", "wipe", "give", "move", "carry"}, f \in Files :
       /\ f = "a" => mv.j = "none"
       /\ op = "carry" => f = "a" /\ ~mv.used /\ \A s \in Tabs : tab[s].op # "carry"
       /\ op = "give" => f = "b" /\ owner[f] = "root" /\ tab[t].lim
       /\ op \in {"cut", "wipe"} => size[f] > 0 /\ Metered(t, f)
       /\ op = "move" => tab[t].lim
       /\ op = "write" => size[f] < Limit + 1
       /\ Step(t, [op |-> op, f |-> f, left |-> tab[t].left - 1,
                   pc |-> IF op = "wipe" THEN "wiping"
                          ELSE IF op = "carry" THEN "carry"
                          ELSE IF op = "move" THEN (IF FixMove THEN "steady" ELSE "move")
                          ELSE IF op = "give" \/ Metered(t, f) THEN "lock" ELSE "loose"])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Handing == \E t \in Tabs : tab[t].op = "give" /\ tab[t].pc \in {"held", "giving"}

Loose(t) ==
  /\ tab[t].pc = "loose"
  /\ size' = [size EXCEPT ![tab[t].f] = @ + 1]
  /\ raced' = (raced \/ (set = "yes" /\ tab[t].f = "b" /\ (owner["b"] = "u" \/ Handing)))
  /\ End(t)
  /\ UNCHANGED <<owner, place, rec, shared, excl, flock, set, bad, wrong, top>>

Lock(t) ==
  LET me == tab[t] IN
  /\ me.pc = "lock"
  /\ excl = 0
  /\ flock[me.f] = 0
  /\ IF me.op = "give" /\ owner[me.f] = "u"
     THEN End(t) /\ UNCHANGED <<shared, flock>>
     ELSE /\ shared' = shared \cup {t}
          /\ flock' = [flock EXCEPT ![me.f] = t]
          /\ Step(t, [pc |-> "held", was |-> size[me.f]])
  /\ UNCHANGED <<size, owner, place, rec, excl, set, raced, bad, wrong, top>>

Need(t) == IF tab[t].op = "give" THEN tab[t].was ELSE 1
Sure(t) == IF tab[t].op = "give" THEN rec.known ELSE SureUnder

Reserve(t) ==
  LET me == tab[t]
      fits == rec.used + Need(t) <= Limit IN
  /\ me.pc = "held"
  /\ me.op \in {"write", "give"}
  /\ IF ~Sure(t) \/ (~fits /\ ~SureOver)
     THEN /\ Unlock(t)
          /\ Step(t, [pc |-> "bump"])
          /\ UNCHANGED <<rec, wrong>>
     ELSE IF ~fits
     THEN /\ wrong' = (wrong \/ Total(size, owner) + Pending + Need(t) <= Limit)
          /\ Unlock(t)
          /\ End(t)
          /\ UNCHANGED rec
     ELSE /\ rec' = [rec EXCEPT !.used = IF FixReserve THEN @ + Need(t) ELSE @,
                                !.tabs = @ \cup {t},
                                !.under = IF me.op = "give" /\ FixGiven THEN @ + 1 ELSE @]
          /\ Step(t, [pc |-> IF me.op = "give" THEN "giving" ELSE "land"])
          /\ UNCHANGED <<shared, flock, wrong>>
  /\ bad' = (bad \/ (tab'[t].pc = "land" /\ Total(size, owner) + 1 > Limit))
  /\ UNCHANGED <<size, owner, place, excl, set, raced, top>>

Late(t) == IF FixReserve THEN rec ELSE [rec EXCEPT !.used = @ + Need(t)]

Land(t) ==
  /\ tab[t].pc = "land"
  /\ size' = [size EXCEPT ![tab[t].f] = @ + 1]
  /\ rec' = Late(t)
  /\ Unlock(t)
  /\ End(t)
  /\ UNCHANGED <<owner, place, excl, set, raced, bad, wrong, top>>

Giving(t) ==
  /\ tab[t].pc = "giving"
  /\ owner' = [owner EXCEPT ![tab[t].f] = "u"]
  /\ rec' = Late(t)
  /\ Unlock(t)
  /\ End(t)
  /\ UNCHANGED <<size, place, excl, set, raced, bad, wrong, top>>

Enlist(t) ==
  /\ tab[t].pc = "held"
  /\ tab[t].op = "cut"
  /\ rec' = [rec EXCEPT !.tabs = @ \cup {t}]
  /\ Step(t, [pc |-> "cut"])
  /\ UNCHANGED <<size, owner, place, shared, excl, flock, set, raced, bad, wrong, top>>

Cut(t) ==
  /\ tab[t].pc = "cut"
  /\ size' = [size EXCEPT ![tab[t].f] = 0]
  /\ Step(t, [pc |-> "settle"])
  /\ UNCHANGED <<owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Settle(t) ==
  /\ tab[t].pc = "settle"
  /\ rec' = [rec EXCEPT !.used = Minus(@, tab[t].was)]
  /\ Unlock(t)
  /\ End(t)
  /\ UNCHANGED <<size, owner, place, excl, set, raced, bad, wrong, top>>

Wiping(t) ==
  /\ tab[t].pc = "wiping"
  /\ rec' = [rec EXCEPT !.tabs = @ \cup {t}]
  /\ Step(t, [pc |-> "wipe"])
  /\ UNCHANGED <<size, owner, place, shared, excl, flock, set, raced, bad, wrong, top>>

Wipe(t) ==
  /\ tab[t].pc = "wipe"
  /\ flock[tab[t].f] = 0
  /\ size' = [size EXCEPT ![tab[t].f] = 0]
  /\ Step(t, [pc |-> "wiped", was |-> size[tab[t].f]])
  /\ UNCHANGED <<owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Wiped(t) ==
  /\ tab[t].pc = "wiped"
  /\ rec' = [rec EXCEPT !.over = @ + 1]
  /\ End(t)
  /\ UNCHANGED <<size, owner, place, shared, excl, flock, set, raced, bad, wrong, top>>

Steady(t) ==
  /\ tab[t].pc = "steady"
  /\ excl = 0
  /\ shared' = shared \cup {t}
  /\ Step(t, [pc |-> "move"])
  /\ UNCHANGED <<size, owner, place, rec, excl, flock, set, raced, bad, wrong, top>>

Move(t) ==
  /\ tab[t].pc = "move"
  /\ place' = [place EXCEPT ![tab[t].f] = 3 - @]
  /\ Unlock(t)
  /\ End(t)
  /\ UNCHANGED <<size, owner, rec, excl, set, raced, bad, wrong, top>>

Bump(t) ==
  /\ tab[t].pc = "bump"
  /\ rec' = IF SureUnder THEN rec ELSE [rec EXCEPT !.gen = @ + 1]
  /\ Step(t, [pc |-> "wait", gen |-> rec'.gen, lim |-> rec.on])
  /\ UNCHANGED <<size, owner, place, shared, excl, flock, set, raced, bad, wrong, top>>

Moving == {"start", "hide", "show", "retire"}

Adopt(t) ==
  /\ tab[t].pc \notin {"dead", "loose"}
  /\ tab[t].pc \in Moving => t \in shared
  /\ tab[t].gen < rec.gen
  /\ Step(t, [gen |-> rec.gen, lim |-> rec.on])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Wait(t) ==
  /\ tab[t].pc = "wait"
  /\ FixAdopt => \A s \in Alive : tab[s].gen >= tab[t].gen
  /\ excl = 0
  /\ FixSteady => shared = {}
  /\ FixHalf => mv.j # "half"
  /\ excl' = t
  /\ Step(t, [pc |-> "scan1", o |-> rec.over, u |-> rec.under, sum |-> 0, there |-> Alive])
  /\ UNCHANGED <<size, owner, place, rec, shared, flock, set, raced, bad, wrong, top>>

In(p) ==
  (IF place["a"] = p /\ ~mv.hid THEN Of(size, owner, "a") ELSE 0)
    + (IF place["b"] = p THEN Of(size, owner, "b") ELSE 0)

Scan1(t) ==
  /\ tab[t].pc = "scan1"
  /\ Step(t, [pc |-> "scan2", sum |-> In(1)])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Scan2(t) ==
  /\ tab[t].pc = "scan2"
  /\ Step(t, [pc |-> "store", sum |-> tab[t].sum + In(2)])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Store(t) ==
  /\ tab[t].pc = "store"
  /\ rec' = [rec EXCEPT !.used = tab[t].sum, !.known = TRUE, !.atOver = tab[t].o,
                        !.atUnder = tab[t].u, !.tabs = @ \cap (IF FixPrune THEN tab[t].there ELSE Alive)]
  /\ excl' = 0
  /\ IF tab[t].op = "set"
     THEN set' = "yes" /\ top' = Max(Limit, Total(size, owner)) /\ End(t)
     ELSE UNCHANGED <<set, top>> /\ Step(t, [pc |-> "lock"])
  /\ UNCHANGED <<size, owner, place, shared, flock, raced, bad, wrong>>

Crash ==
  /\ Crashes
  /\ tab[2].pc \notin {"dead", "idle"}
  /\ Step(2, [pc |-> "dead"])
  /\ Unlock(2)
  /\ excl' = IF excl = 2 THEN 0 ELSE excl
  /\ UNCHANGED <<size, owner, place, rec, set, raced, bad, wrong, top>>

Flag(t) == IF tab[t].lim /\ FixUnmoved THEN "unmoved" ELSE "half"
Near(s) == tab[s].op \in {"write", "cut", "wipe", "move"} /\ tab[s].f = "a"

Intend(t) ==
  /\ tab[t].pc = "carry"
  /\ mv' = [mv EXCEPT !.j = Flag(t), !.by = t, !.used = TRUE]
  /\ Step(t, [pc |-> "ack"])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Ack(t) ==
  /\ tab[t].pc = "ack"
  /\ \A s \in Alive \ {t} : ~Near(s)
  /\ Step(t, [pc |-> "take"])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top, mv>>

Take(t) ==
  /\ tab[t].pc = "take"
  /\ tab[t].lim => excl = 0
  /\ shared' = IF tab[t].lim THEN shared \cup {t} ELSE shared
  /\ Step(t, [pc |-> "start"])
  /\ UNCHANGED <<size, owner, place, rec, excl, flock, set, raced, bad, wrong, top, mv>>

Start(t) ==
  /\ tab[t].pc = "start"
  /\ mv' = [mv EXCEPT !.j = "half"]
  /\ Step(t, [pc |-> "hide"])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Hide(t) ==
  /\ tab[t].pc = "hide"
  /\ mv' = [mv EXCEPT !.hid = TRUE]
  /\ Step(t, [pc |-> "show"])
  /\ UNCHANGED <<size, owner, place, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Shown == /\ mv' = [mv EXCEPT !.hid = FALSE, !.shown = TRUE, !.rp = IF @ = "none" THEN @ ELSE "retire"]
         /\ place' = [place EXCEPT !["a"] = 3 - @]

Show(t) ==
  /\ tab[t].pc = "show"
  /\ Shown
  /\ Step(t, [pc |-> "retire"])
  /\ UNCHANGED <<size, owner, rec, shared, excl, flock, set, raced, bad, wrong, top>>

Retire(t) ==
  /\ tab[t].pc = "retire"
  /\ mv' = [mv EXCEPT !.j = "none"]
  /\ Unlock(t)
  /\ End(t)
  /\ UNCHANGED <<size, owner, place, rec, excl, set, raced, bad, wrong, top>>

Same == UNCHANGED <<size, owner, tab, shared, excl, flock, set, raced, bad, wrong, top>>

RStart ==
  /\ mv.rp = "none"
  /\ mv.j # "none"
  /\ mv.by \notin Alive
  /\ FixReplay /\ mv.j = "unmoved" => excl = 0
  /\ mv' = [mv EXCEPT !.j = "half", !.rp = IF mv.shown THEN "retire" ELSE "hide"]
  /\ Same /\ UNCHANGED <<place, rec>>

RHide ==
  /\ mv.rp = "hide"
  /\ mv' = [mv EXCEPT !.hid = TRUE, !.rp = "show"]
  /\ Same /\ UNCHANGED <<place, rec>>

RShow == mv.rp = "show" /\ Shown /\ Same /\ UNCHANGED rec

RRetire ==
  /\ mv.rp = "retire"
  /\ mv' = [mv EXCEPT !.j = "none", !.rp = "mark"]
  /\ Same /\ UNCHANGED <<place, rec>>

RMark ==
  /\ mv.rp = "mark"
  /\ mv' = [mv EXCEPT !.rp = "none"]
  /\ rec' = [rec EXCEPT !.under = @ + 1]
  /\ Same /\ UNCHANGED place

Finished ==
  /\ set = "yes"
  /\ mv.j = "none"
  /\ mv.rp = "none"
  /\ \A t \in Alive : tab[t].pc = "idle"
  /\ UNCHANGED vars

Carry ==
  \/ RStart \/ RHide \/ RShow \/ RRetire \/ RMark
  \/ \E t \in Tabs : Intend(t) \/ Ack(t) \/ Take(t) \/ Start(t) \/ Hide(t) \/ Show(t) \/ Retire(t)

Rest ==
  \/ Set
  \/ Finished
  \/ Crash
  \/ \E t \in Tabs :
       \/ Begin(t) \/ Loose(t) \/ Lock(t) \/ Reserve(t) \/ Land(t) \/ Giving(t)
       \/ Enlist(t) \/ Cut(t) \/ Settle(t) \/ Wiping(t) \/ Wipe(t) \/ Wiped(t) \/ Steady(t) \/ Move(t)
       \/ Bump(t) \/ Adopt(t) \/ Wait(t) \/ Scan1(t) \/ Scan2(t) \/ Store(t)

Next == Carry \/ (Rest /\ UNCHANGED mv)

Spec == Init /\ [][Next]_vars

Under == set = "yes" /\ ~raced => Total(size, owner) <= top
Later == ~bad
Honest == ~wrong
Free == \A t \in Alive : tab[t].pc = "ack" =>
  \A s \in Alive \ {t} : ~(Near(s) /\ tab[s].pc = "wait" /\ mv.j = "half")
ReachReplay == ~(mv.rp = "mark" /\ rec.known)
ReachRefused == ~(set = "yes" /\ tab[2].pc = "held" /\ rec.used >= Limit /\ SureOver)
ReachRaced == ~(raced /\ Total(size, owner) > Limit)
====
