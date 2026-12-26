---- MODULE LiveThreads ----
(* thread_signal(tid, 0) answers yes for every thread of a WASIX process that is alive and
   ESRCH for every one that has ended, while other threads start and end threads at the same
   time (#2942).

   The threads of a process share the ids words: RUNNING (running) counts the threads besides
   the main one, LAST_TID (last) is the newest thread id, and WASM_MAX_THREADS words from
   LIVE_TIDS (slots) hold the ids of the threads that are alive, 0 where free. Every step below
   is one atomic operation on them, and steps of different threads interleave freely.

   Start, WasiThreads.spawn, by any live thread, the main thread 1 included: Reserve adds one to
   RUNNING; at the cap the start is refused and Undo takes it back (EAGAIN). Fail is a
   beforeSpawn that throws, undone the same way. Name takes the next id. Publish is
   swapLive(0, tid): it goes round the slots and puts the id into the first one that a
   compareExchange finds free, one slot per step. Post sends the start: from here on the new
   thread runs and its id is known, to its creator and through memory to every other thread.

   End, WasiThreads.exited, called by runWasiThread once the thread's function has returned or
   thread_exit was called: Clear is swapLive(tid, 0), one slot per step, and Release takes the
   thread's one from RUNNING. The other ways a thread ends (proc_exit, a trap) end the process.

   Probe, WasiThreads.alive from thread_signal, reads one slot per step (Look) and answers yes
   at the first that holds the id, no after the last. It writes nothing, so one prober that asks
   for any id at any time stands for every thread. The main thread's id and ids below it are
   answered without the table and are left out.

   Found: a probe for a known id answers no only if that thread was already ending.
   Ended: a probe answers yes only for an id that was given out, and not for a thread whose
   exited had returned before the probe began. OneSlot: a known thread that is not ending is in
   exactly one slot. Clean: no slot holds a thread that has ended. Room: while a start looks for
   a slot, one is free, so it never waits for another thread to end. Count: RUNNING is the
   number of starts and threads that hold a place. Ends: a start finds its slot, a thread that
   ends is cleared and gone, and a probe is answered.

   Guards, each with the Broken configuration that leaves it out:
     FixClaim, BrokenClaim: Publish takes a slot with compareExchange. With a load and then a
       store (Store) two starts take the same slot, and one live thread is in none.
     FixPublish, BrokenPublish: the id is published before the start is posted. After it, a
       known thread is answered ESRCH.
     FixRelease, BrokenRelease: the slot is cleared before the place is given back. After it, a
       new start can find every slot taken.
     FixTable, BrokenTable: the answer comes from the slots. From the range of ids given out
       (WasiThreads.known), a thread that has ended is answered yes.
     Slots, BrokenSlots: threadCap never exceeds the number of slots. With fewer slots than
       threads besides the main one, a start looks for one for ever.
   Each has the bounds of a configuration that holds and differs from it only in its guard.
   The compareExchange in Clear needs no Broken configuration: only the thread itself clears
   its id and ids are not used twice, so a load and a store would do.

   Configurations: LiveThreads has as many slots as the largest cap (Slots = Cap), as in the
   code, and two starts at the same time. LiveThreadsReuse starts more threads than there are
   slots. LiveThreadsTight has no slot to spare (Slots = Cap - 1): the main thread takes none.
   BrokenReachReused, BrokenReachPassed and BrokenReachRefused show that a slot is taken a second
   time, that a start passes a slot which another start took first, and that a start is refused.

   Bounds: ids up to MaxTid, one probe at a time. Ends is checked in LiveThreadsReuse and
   LiveThreadsTight, and holds because ids are bounded: a start could miss the free slot again
   and again only while other threads keep starting and ending. Left out: a postMessage that
   throws, after which the start's place and slot stay taken; signals other than 0, which still
   ask WasiThreads.known; and the kernel's own count of a process's threads (spawnThread in
   src/kernel/host.ts). On the async host the same functions run with fewer interleavings,
   because its threads take turns in one realm.

   Code (compared with this model; `npm run models -- --stamp LiveThreads` after comparing
   again):
     src/process/wasi/wasi-threads.ts WasiThreads.constructor 36b0623d
     src/process/wasi/wasi-threads.ts WasiThreads.spawn 35c70d14
     src/process/wasi/wasi-threads.ts WasiThreads.exited 4b39a2ba
     src/process/wasi/wasi-threads.ts WasiThreads.alive ab88d8ec
     src/process/wasi/wasi-threads.ts WasiThreads.swapLive a6bd7732
     src/process/wasi/wasi-threads.ts threadCap 707da379
     src/kernel/protocol.ts WASM_MAX_THREADS 81e69d5b
     src/process/wasi/wasi-files.ts LIVE_TIDS 75742c48
     src/process/wasi/wasi-files.ts SHARED_IDS_BYTES 0ed5fae3
     src/process/wasi/wasix-host.ts WasixHost.threadImports 20e87692
     src/process/wasi/wasi-runtime.ts mainThreads 59bc5d74
     src/process/wasi/wasi-runtime.ts runWasiThread 37a52fef
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Cap, Slots, MaxTid, FixClaim, FixPublish, FixRelease, FixTable

Main == 1
Threads == 1..MaxTid
Others == 2..MaxTid
S == 1..Slots

VARIABLES running, last, slots, pc, new, at, known, probe, past
table == <<running, last, slots>>
vars == <<running, last, slots, pc, new, at, known, probe, past>>

Off == [st |-> "off", tid |-> 0, at |-> 1, known |-> FALSE, gone |-> FALSE]

Init == /\ running = 0
        /\ last = Main
        /\ slots = [i \in S |-> 0]
        /\ pc = [t \in Threads |-> IF t = Main THEN "run" ELSE "none"]
        /\ new = [t \in Threads |-> 0]
        /\ at = [t \in Threads |-> 1]
        /\ known = {}
        /\ probe = Off
        /\ past = [used |-> {}, saw |-> {}]

Around(i) == (i % Slots) + 1
Saw(what) == past' = [past EXCEPT !.saw = past.saw \cup {what}]
Go(t, to) == pc' = [pc EXCEPT ![t] = to]

Reserve(t) == /\ pc[t] = "run" /\ last < MaxTid
              /\ running' = running + 1
              /\ Go(t, IF running + 1 >= Cap THEN "undo" ELSE "reserved")
              /\ IF running + 1 >= Cap THEN Saw("refused") ELSE UNCHANGED past
              /\ UNCHANGED <<last, slots, new, at, known, probe>>

Fail(t) == /\ pc[t] = "reserved"
           /\ Go(t, "undo")
           /\ UNCHANGED <<table, new, at, known, probe, past>>

Undo(t) == /\ pc[t] = "undo"
           /\ running' = running - 1
           /\ Go(t, "run")
           /\ UNCHANGED <<last, slots, new, at, known, probe, past>>

Name(t) == /\ pc[t] = "reserved" /\ last < MaxTid
           /\ last' = last + 1
           /\ new' = [new EXCEPT ![t] = last + 1]
           /\ at' = [at EXCEPT ![t] = 1]
           /\ Go(t, IF FixPublish THEN "publish" ELSE "post")
           /\ UNCHANGED <<running, slots, known, probe, past>>

Published(t) == IF FixPublish THEN "post" ELSE "run"

Take(t) == /\ slots' = [slots EXCEPT ![at[t]] = new[t]]
           /\ Go(t, Published(t))
           /\ IF at[t] \in past.used
                THEN Saw("reused")
                ELSE past' = [past EXCEPT !.used = past.used \cup {at[t]}]

Publish(t) == /\ pc[t] = "publish"
              /\ IF slots[at[t]] = 0
                   THEN /\ IF FixClaim
                             THEN Take(t)
                             ELSE Go(t, "store") /\ UNCHANGED <<slots, past>>
                        /\ UNCHANGED at
                   ELSE /\ at' = [at EXCEPT ![t] = Around(at[t])]
                        /\ IF slots[at[t]] > new[t] THEN Saw("passed") ELSE UNCHANGED past
                        /\ UNCHANGED <<slots, pc>>
              /\ UNCHANGED <<running, last, new, known, probe>>

Store(t) == /\ pc[t] = "store"
            /\ Take(t)
            /\ UNCHANGED <<running, last, new, at, known, probe>>

Post(t) == /\ pc[t] = "post"
           /\ pc' = [pc EXCEPT ![t] = IF FixPublish THEN "run" ELSE "publish", ![new[t]] = "run"]
           /\ known' = known \cup {new[t]}
           /\ UNCHANGED <<table, new, at, probe, past>>

Exit(t) == /\ pc[t] = "run" /\ t # Main
           /\ at' = [at EXCEPT ![t] = 1]
           /\ Go(t, IF FixRelease THEN "clear" ELSE "release")
           /\ UNCHANGED <<table, new, known, probe, past>>

Clear(t) == /\ pc[t] = "clear"
            /\ IF slots[at[t]] = t
                 THEN /\ slots' = [slots EXCEPT ![at[t]] = 0]
                      /\ Go(t, IF FixRelease THEN "release" ELSE "gone")
                      /\ UNCHANGED at
                 ELSE /\ at' = [at EXCEPT ![t] = Around(at[t])]
                      /\ UNCHANGED <<slots, pc>>
            /\ UNCHANGED <<running, last, new, known, probe, past>>

Release(t) == /\ pc[t] = "release"
              /\ running' = running - 1
              /\ Go(t, IF FixRelease THEN "gone" ELSE "clear")
              /\ UNCHANGED <<last, slots, new, at, known, probe, past>>

Ask(t) == /\ probe.st = "off"
          /\ probe' = [st |-> "look", tid |-> t, at |-> 1, known |-> t \in known,
                       gone |-> pc[t] = "gone"]
          /\ UNCHANGED <<table, pc, new, at, known, past>>

Look == /\ probe.st = "look"
        /\ IF FixTable
             THEN probe' = IF slots[probe.at] = probe.tid THEN [probe EXCEPT !.st = "yes"]
                           ELSE IF probe.at = Slots THEN [probe EXCEPT !.st = "no"]
                           ELSE [probe EXCEPT !.at = probe.at + 1]
             ELSE probe' = [probe EXCEPT !.st = IF probe.tid <= last THEN "yes" ELSE "no"]
        /\ UNCHANGED <<table, pc, new, at, known, past>>

Answered == /\ probe.st \in {"yes", "no"}
            /\ probe' = Off
            /\ UNCHANGED <<table, pc, new, at, known, past>>

Going(t) == Undo(t) \/ Fail(t) \/ Name(t) \/ Publish(t) \/ Store(t) \/ Post(t) \/ Clear(t)
            \/ Release(t)

Next == \/ \E t \in Threads : Reserve(t) \/ Exit(t) \/ Going(t)
        \/ \E t \in Others : Ask(t)
        \/ Look \/ Answered

Spec == Init /\ [][Next]_vars /\ WF_vars(Look) /\ \A t \in Threads : WF_vars(Going(t))

Ending(t) == pc[t] \in {"clear", "release", "gone"}
Holding(t) == pc[t] \in {"undo", "reserved", "publish", "store", "post"}
In(t) == {i \in S : slots[i] = t}

TypeOK == /\ running \in 0..(2 * MaxTid)
          /\ last \in Threads
          /\ slots \in [S -> {0} \cup Others]
          /\ pc \in [Threads -> {"none", "run", "undo", "reserved", "publish", "store", "post",
                                 "clear", "release", "gone"}]
          /\ new \in [Threads -> {0} \cup Others]
          /\ at \in [Threads -> S]
          /\ known \subseteq Others
          /\ probe.st \in {"off", "look", "yes", "no"}

Found == (probe.st = "no" /\ probe.known) => Ending(probe.tid)

Ended == probe.st = "yes" => (probe.tid <= last /\ ~probe.gone)

OneSlot == \A t \in known : ~Ending(t) => Cardinality(In(t)) = 1

Clean == \A t \in Others : pc[t] = "gone" => In(t) = {}

Room == (\E t \in Threads : pc[t] = "publish") => In(0) # {}

Count == running = Cardinality({t \in Threads : Holding(t)})
                   + Cardinality({t \in Others : pc[t] \notin {"none", "gone"}})

Ends == /\ \A t \in Threads : (pc[t] = "publish") ~> (pc[t] = "post")
        /\ \A t \in Others : (pc[t] = "clear") ~> (pc[t] = "gone")
        /\ (probe.st = "look") ~> (probe.st # "look")

NotReachReused == "reused" \notin past.saw
NotReachPassed == "passed" \notin past.saw
NotReachRefused == "refused" \notin past.saw
====
