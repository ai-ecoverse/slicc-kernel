---- MODULE MemoryRoom ----
(* A program with a large shared memory starts when the page has room for it. When the browser refuses the
   memory, the start waits until another such program ends, and it never waits for one that can't (#3179).

   Programs 1 and 2 are started by the page. 1 starts 3 and 5, one after the other, and 2 starts 4. A
   program that starts another waits for the answer, and ends only once its children have ended, as cargo
   does with rustc. Each has one memory, and the page has room for Room of them (room is what is left).

   Start    the kernel starts the worker (Launcher.admitted): the program is in live from then on, and the
            kernel notes how many have ended so far (since).
   Take     the browser gives the memory. Ready: the kernel hears of it, and answers the parent.
   Refuse   it refuses. Leave: the worker is gone, the kernel takes the program out of live (FixLeave,
            BigMemories.left), and the start waits (BigMemories.freed).
   End      a program ends: its worker goes, and with it its memory. Over: BACK_MS later the kernel counts
            the end and takes it out of live (BigMemories.began). Without FixBack it does so at the end,
            before the memory is back (Back).
   Retry    a start that waits sees that a program has ended since it was tried (FixSince: since the try
            began, not since the wait began), and is tried again.
   GiveUp   it fails with EAGAIN when no other can end: all that are in live wait for it, its parent and
            theirs (JobTable.above), or all of them wait for some start that waits, and it is the latest of
            these (FixMutual, BigMemories.hopeless). Then its parent goes on and can end. Here the first
            is a case of the second. The kernel checks it on its own for a parent that starts several
            programs at once from threads: only the latest would give up, and nothing wakes the others.

   Settled: each start is answered in the end: the program runs, or the parent gets EAGAIN. Honest: a
   start fails only when there is no room.

   Broken: BrokenLeave keeps a refused program in live, and others wait for it for ever; BrokenBack counts
   an end before its memory is back, and BrokenSince misses an end that came between the try and the wait:
   in both a start fails although there is room. BrokenMutual has two programs wait for each other's end,
   each with a start that waits, and Settled fails. BrokenReachRetry and BrokenReachMutual show that a start gets in after it waited, and that
   one gives up although others than its parents are in live.

   Left out: the time limit, which ends every wait after 30 seconds without an end, so that Settled has to
   hold without it; the smaller maximum that is asked for first; a program that is killed while a start of its
   own waits: that start leaves the wait at once and isn't tried again (freed, admitted; ExecSignals has
   it for an exec); and programs
   without a shared memory, for which WasmMemories counts.

   Code (compared with this model; `npm run models -- --stamp MemoryRoom` after comparing again):
     src/kernel/wasm-memories.ts BigMemories.starting c540e27e
     src/kernel/wasm-memories.ts BigMemories.began c2065216
     src/kernel/wasm-memories.ts BigMemories.left 74ede55e
     src/kernel/wasm-memories.ts BigMemories.freed f8de96ee
     src/kernel/wasm-memories.ts BigMemories.hopeless 7733c8c6
     src/kernel/jobs.ts JobTable.above 3c5152f0
     src/launcher.ts Launcher.admitted 3e698e02
     src/launcher.ts Launcher.roomFor 9f8cd7cb
     src/process/wasi/wasi-runtime.ts newImportedMemory 93905f41
     src/process/wasi/wasi-runtime.ts sharedMemory c1c0f500
*)
EXTENDS Naturals

CONSTANTS Room, FixLeave, FixBack, FixSince, FixMutual

P == 1..5
Parent == [p \in P |-> IF p \in {3, 5} THEN 1 ELSE IF p = 4 THEN 2 ELSE 0]
Above(p) == IF Parent[p] = 0 THEN {} ELSE {Parent[p]}
Children(p) == {c \in P : Parent[c] = p}

VARIABLES st, room, live, ends, since, turn, next, dishonest, seen
vars == <<st, room, live, ends, since, turn, next, dishonest, seen>>

Init == /\ st = [p \in P |-> "none"]
        /\ room = Room
        /\ live = {} /\ ends = 0 /\ next = 1
        /\ since = [p \in P |-> 0]
        /\ turn = [p \in P |-> 0]
        /\ dishonest = FALSE
        /\ seen = {}

Pending == {"trying", "has", "refused", "waits"}
Busy(p) == \E c \in Children(p) : st[c] \in Pending
Waiting == {p \in P : st[p] = "waits"}

Try(p) == /\ live' = live \cup {p}
          /\ since' = [since EXCEPT ![p] = ends]

Start(p) == /\ st[p] = "none"
            /\ \A q \in Above(p) : st[q] = "runs" /\ ~Busy(q)
            /\ st' = [st EXCEPT ![p] = "trying"]
            /\ Try(p)
            /\ UNCHANGED <<room, ends, turn, next, dishonest, seen>>

Take(p) == /\ st[p] = "trying" /\ room > 0
           /\ room' = room - 1
           /\ st' = [st EXCEPT ![p] = "has"]
           /\ UNCHANGED <<live, ends, since, turn, next, dishonest, seen>>

Ready(p) == /\ st[p] = "has"
            /\ st' = [st EXCEPT ![p] = "runs"]
            /\ seen' = seen \cup IF turn[p] > 0 THEN {"retry"} ELSE {}
            /\ UNCHANGED <<room, live, ends, since, turn, next, dishonest>>

Refuse(p) == /\ st[p] = "trying" /\ room = 0
             /\ st' = [st EXCEPT ![p] = "refused"]
             /\ UNCHANGED <<room, live, ends, since, turn, next, dishonest, seen>>

Leave(p) == /\ st[p] = "refused"
            /\ st' = [st EXCEPT ![p] = "waits"]
            /\ live' = IF FixLeave THEN live \ {p} ELSE live
            /\ since' = [since EXCEPT ![p] = IF FixSince THEN @ ELSE ends]
            /\ turn' = [turn EXCEPT ![p] = next]
            /\ next' = next + 1
            /\ UNCHANGED <<room, ends, dishonest, seen>>

Count(p) == ends' = ends + 1 /\ live' = live \ {p}

End(p) == /\ st[p] = "runs"
          /\ \A c \in Children(p) : st[c] \in {"none", "failed", "gone"}
          /\ st' = [st EXCEPT ![p] = "over"]
          /\ IF FixBack THEN room' = room + 1 /\ UNCHANGED <<live, ends>>
                        ELSE Count(p) /\ UNCHANGED room
          /\ UNCHANGED <<since, turn, next, dishonest, seen>>

Over(p) == /\ st[p] = "over"
           /\ st' = [st EXCEPT ![p] = "gone"]
           /\ IF FixBack THEN Count(p) /\ UNCHANGED room
                         ELSE room' = room + 1 /\ UNCHANGED <<live, ends>>
           /\ UNCHANGED <<since, turn, next, dishonest, seen>>

Retry(p) == /\ st[p] = "waits" /\ ends # since[p]
            /\ st' = [st EXCEPT ![p] = "trying"]
            /\ Try(p)
            /\ UNCHANGED <<room, ends, turn, next, dishonest, seen>>

Alone(p) == live \subseteq Above(p)
Latest(p) == \A q \in Waiting : turn[q] <= turn[p]
Mutual(p) == /\ FixMutual /\ Latest(p)
             /\ \A q \in live : \E w \in Waiting : q \in Above(w)

GiveUp(p) == /\ st[p] = "waits" /\ ends = since[p]
             /\ Alone(p) \/ Mutual(p)
             /\ st' = [st EXCEPT ![p] = "failed"]
             /\ dishonest' = (dishonest \/ room > 0)
             /\ seen' = seen \cup IF live \subseteq Above(p) THEN {} ELSE {"mutual"}
             /\ UNCHANGED <<room, live, ends, since, turn, next>>

Kernel(p) == Take(p) \/ Ready(p) \/ Refuse(p) \/ Leave(p) \/ Over(p) \/ Retry(p) \/ GiveUp(p)
Next == \E p \in P : Start(p) \/ End(p) \/ Kernel(p)

Spec == Init /\ [][Next]_vars /\ \A p \in P : WF_vars(Kernel(p)) /\ WF_vars(End(p))

TypeOK == /\ room \in 0..Room
          /\ live \subseteq P
          /\ \A p \in P : st[p] \in Pending \cup {"none", "runs", "over", "gone", "failed"}
Honest == ~dishonest
Settled == \A p \in P : st[p] = "trying" ~> st[p] \in {"runs", "over", "gone", "failed"}

NotReachRetry == "retry" \notin seen
NotReachMutual == "mutual" \notin seen
====
