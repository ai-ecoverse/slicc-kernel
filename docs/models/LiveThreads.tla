---- MODULE LiveThreads ----
(* thread_signal(tid, 0) answers yes for every thread of a WASIX process that is alive and
   ESRCH for every one that has ended, while other threads start and end threads at the same
   time (#2942). Any other signal reaches that thread or answers ESRCH, never the rest of the
   program because the thread has ended or has only just started (#2953).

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

   Signal, with Signal: a probe that answers yes goes on to the kernel as thread-kill (Sent). The
   kernel learns of threads from messages that each come on the sender's own channel, so in any
   order between threads: KStart takes a posted start (spawnThread, ThreadTable.set) and KEnd the
   message of a thread that is gone (endThread). KTake is WasmProcess.threadKill: a live thread
   gets the signal in its header (arrived), one that has ended is answered no, and for one whose
   start the kernel hasn't seen it waits (ThreadTable.alive). The new thread's own startup makes
   kernel calls before its instance can run a handler (Startup) until Boot, which is
   SignalGate.release in runWasiThread. Deliver runs the handler, or takes the default action, at
   one of the thread's calls or loop checks. Exit is the point after which libc no longer
   delivers: the thread's last call before it delivers what is pending, and what arrives later is
   dropped with the thread (Dropped), as on Linux. A thread whose starts are refused for ever
   still delivers between them (SF). A caught signal is assumed; without a handler
   the kernel applies the default action to the program at KTake, in the same cases.

   Found: a probe for a known id answers no only if that thread was already ending.
   Ended: a probe answers yes only for an id that was given out, and not for a thread whose
   exited had returned before the probe began. OneSlot: a known thread that is not ending is in
   exactly one slot. Clean: no slot holds a thread that has ended. Room: while a start looks for
   a slot, one is free, so it never waits for another thread to end. Count: RUNNING is the
   number of starts and threads that hold a place. Ends: a start finds its slot, a thread that
   ends is cleared and gone, and a probe is answered. Own: a signal is never handed to the
   process in place of the thread. Kept: none is lost in a thread's startup. Handled: a signal
   that arrived is handled, or its thread is ending. Reached: every signal ends in one of
   those or in ESRCH.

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
     FixWait, BrokenWait: the kernel waits for a start it hasn't seen. Without it, a signal to a
       thread that is alive goes to the process.
     FixEnded, BrokenEnded: the kernel answers ESRCH for a thread that ended after the table was
       read. Without it, as before #2953, the signal goes to the process.
     FixHold, BrokenHold: the new thread's gate is held until Boot. Without it, a startup call
       takes the signal and no handler runs.
   Each has the bounds of a configuration that holds and differs from it only in its guard.
   The compareExchange in Clear needs no Broken configuration: only the thread itself clears
   its id and ids are not used twice, so a load and a store would do.

   Configurations: LiveThreads has as many slots as the largest cap (Slots = Cap), as in the
   code, and two starts at the same time. LiveThreadsReuse starts more threads than there are
   slots. LiveThreadsTight has no slot to spare (Slots = Cap - 1): the main thread takes none.
   LiveThreadsSignal asks with a signal; the others ask with signal 0.
   BrokenReachReused, BrokenReachPassed and BrokenReachRefused show that a slot is taken a second
   time, that a start passes a slot which another start took first, and that a start is refused.

   Bounds: ids up to MaxTid, one probe at a time. Ends is checked in LiveThreadsReuse and
   LiveThreadsTight, and holds because ids are bounded: a start could miss the free slot again
   and again only while other threads keep starting and ending. Left out: a postMessage that
   throws, after which the start's place and slot stay taken and a signal to it is answered ESRCH
   after START_WAIT_MS; more than one signal at a time, and masks; a signal for the process,
   which SharedSignals has; and the kernel's own count of a process's threads (spawnThread in
   src/kernel/host.ts). On the async host the same functions run with fewer interleavings,
   because its threads take turns in one realm.

   Code (compared with this model; `npm run models -- --stamp LiveThreads` after comparing
   again):
     src/process/wasi/wasi-threads.ts WasiThreads.constructor 36b0623d
     src/process/wasi/wasi-threads.ts WasiThreads.spawn 35c70d14
     src/process/wasi/wasi-threads.ts WasiThreads.exited 4b39a2ba
     src/process/wasi/wasi-threads.ts WasiThreads.alive 2af07dcc
     src/process/wasi/wasi-threads.ts holdsThread 30ccd489
     src/process/wasi/wasi-threads.ts WasiThreads.swapLive a6bd7732
     src/process/wasi/wasi-threads.ts threadCap 707da379
     src/kernel/protocol.ts WASM_MAX_THREADS 81e69d5b
     src/process/wasi/wasi-files.ts LIVE_TIDS 75742c48
     src/process/wasi/wasi-files.ts SHARED_IDS_BYTES 0ed5fae3
     src/process/wasi/wasix-host.ts WasixHost.threadImports 45c22423
     src/kernel/thread-table.ts ThreadTable.set a95dc9b6
     src/kernel/thread-table.ts ThreadTable.alive 127eb4d3
     src/kernel/thread-table.ts ThreadTable.started 36439477
     src/kernel/process.ts WasmProcess.threadKill 1ae4bcf0
     src/kernel/host.ts threadHooks 13cc264c
     src/kernel/host.ts killThread 693f6ddb
     src/process/process-signals.ts SignalGate.release 1a69de18
     src/process/process-signals.ts SignalGate.deliver f8b0aaa8
     src/process/wasi/wasi-runtime.ts kernelOf 7dc8b786
     src/process/wasi/wasi-runtime.ts mainThreads 59bc5d74
     src/process/wasi/wasi-runtime.ts runWasiThread 03384d3e
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Cap, Slots, MaxTid, FixClaim, FixPublish, FixRelease, FixTable, Signal, FixWait,
          FixEnded, FixHold

Main == 1
Threads == 1..MaxTid
Others == 2..MaxTid
S == 1..Slots

VARIABLES running, last, slots, pc, new, at, known, probe, past, kern, booted
table == <<running, last, slots>>
vars == <<running, last, slots, pc, new, at, known, probe, past, kern, booted>>
kernel == <<kern, booted>>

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
        /\ kern = [t \in Others |-> "none"]
        /\ booted = {}

Around(i) == (i % Slots) + 1
Saw(what) == past' = [past EXCEPT !.saw = past.saw \cup {what}]
Go(t, to) == pc' = [pc EXCEPT ![t] = to]

Reserve(t) == /\ pc[t] = "run" /\ last < MaxTid
              /\ running' = running + 1
              /\ Go(t, IF running + 1 >= Cap THEN "undo" ELSE "reserved")
              /\ IF running + 1 >= Cap THEN Saw("refused") ELSE UNCHANGED past
              /\ UNCHANGED <<last, slots, new, at, known, probe, kernel>>

Fail(t) == /\ pc[t] = "reserved"
           /\ Go(t, "undo")
           /\ UNCHANGED <<table, new, at, known, probe, past, kernel>>

Undo(t) == /\ pc[t] = "undo"
           /\ running' = running - 1
           /\ Go(t, "run")
           /\ UNCHANGED <<last, slots, new, at, known, probe, past, kernel>>

Name(t) == /\ pc[t] = "reserved" /\ last < MaxTid
           /\ last' = last + 1
           /\ new' = [new EXCEPT ![t] = last + 1]
           /\ at' = [at EXCEPT ![t] = 1]
           /\ Go(t, IF FixPublish THEN "publish" ELSE "post")
           /\ UNCHANGED <<running, slots, known, probe, past, kernel>>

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
              /\ UNCHANGED <<running, last, new, known, probe, kernel>>

Store(t) == /\ pc[t] = "store"
            /\ Take(t)
            /\ UNCHANGED <<running, last, new, at, known, probe, kernel>>

Post(t) == /\ pc[t] = "post"
           /\ pc' = [pc EXCEPT ![t] = IF FixPublish THEN "run" ELSE "publish", ![new[t]] = "run"]
           /\ known' = known \cup {new[t]}
           /\ UNCHANGED <<table, new, at, probe, past, kernel>>

Exit(t) == /\ pc[t] = "run" /\ t # Main
           /\ Signal => t \in booted /\ ~(probe.st = "arrived" /\ probe.tid = t)
           /\ at' = [at EXCEPT ![t] = 1]
           /\ Go(t, IF FixRelease THEN "clear" ELSE "release")
           /\ UNCHANGED <<table, new, known, probe, past, kernel>>

Clear(t) == /\ pc[t] = "clear"
            /\ IF slots[at[t]] = t
                 THEN /\ slots' = [slots EXCEPT ![at[t]] = 0]
                      /\ Go(t, IF FixRelease THEN "release" ELSE "gone")
                      /\ UNCHANGED at
                 ELSE /\ at' = [at EXCEPT ![t] = Around(at[t])]
                      /\ UNCHANGED <<slots, pc>>
            /\ UNCHANGED <<running, last, new, known, probe, past, kernel>>

Release(t) == /\ pc[t] = "release"
              /\ running' = running - 1
              /\ Go(t, IF FixRelease THEN "gone" ELSE "clear")
              /\ UNCHANGED <<last, slots, new, at, known, probe, past, kernel>>

Ask(t) == /\ probe.st = "off"
          /\ probe' = [st |-> "look", tid |-> t, at |-> 1, known |-> t \in known,
                       gone |-> pc[t] = "gone"]
          /\ UNCHANGED <<table, pc, new, at, known, past, kernel>>

Look == /\ probe.st = "look"
        /\ IF FixTable
             THEN probe' = IF slots[probe.at] = probe.tid THEN [probe EXCEPT !.st = "yes"]
                           ELSE IF probe.at = Slots THEN [probe EXCEPT !.st = "no"]
                           ELSE [probe EXCEPT !.at = probe.at + 1]
             ELSE probe' = [probe EXCEPT !.st = IF probe.tid <= last THEN "yes" ELSE "no"]
        /\ UNCHANGED <<table, pc, new, at, known, past, kernel>>

Answered == /\ probe.st \in {"yes", "no", "process", "lost", "handled", "dropped"}
            /\ probe' = IF probe.st = "yes" /\ Signal THEN [probe EXCEPT !.st = "sent"] ELSE Off
            /\ UNCHANGED <<table, pc, new, at, known, past, kernel>>

KStart(t) == /\ Signal /\ t \in known /\ kern[t] = "none"
             /\ kern' = [kern EXCEPT ![t] = "live"]
             /\ UNCHANGED <<table, pc, new, at, known, probe, past, booted>>

KEnd(t) == /\ pc[t] = "gone" /\ kern[t] = "live"
           /\ kern' = [kern EXCEPT ![t] = "ended"]
           /\ UNCHANGED <<table, pc, new, at, known, probe, past, booted>>

Got(what) == /\ probe' = [probe EXCEPT !.st = what]
             /\ UNCHANGED <<table, pc, new, at, known, past, kernel>>

KTake == /\ probe.st = "sent"
         /\ LET k == kern[probe.tid]
            IN /\ k = "none" => ~FixWait
               /\ Got(IF k = "live" THEN "arrived"
                      ELSE IF k = "ended" /\ FixEnded THEN "no" ELSE "process")

Startup == /\ probe.st = "arrived" /\ probe.tid \notin booted /\ ~FixHold
           /\ Got("lost")

Deliver == /\ probe.st = "arrived" /\ probe.tid \in booted /\ pc[probe.tid] = "run"
           /\ Got("handled")

Dropped == /\ probe.st = "arrived" /\ pc[probe.tid] \in {"clear", "release", "gone"}
           /\ Got("dropped")

Boot(t) == /\ Signal /\ t \in known \ booted
           /\ booted' = booted \cup {t}
           /\ UNCHANGED <<table, pc, new, at, known, probe, past, kern>>

Kernel == KTake \/ Startup \/ Deliver \/ Dropped \/ Answered

Going(t) == Undo(t) \/ Fail(t) \/ Name(t) \/ Publish(t) \/ Store(t) \/ Post(t) \/ Clear(t)
            \/ Release(t)

Next == \/ \E t \in Threads : Reserve(t) \/ Exit(t) \/ Going(t)
        \/ \E t \in Others : Ask(t)
        \/ \E t \in Others : KStart(t) \/ KEnd(t) \/ Boot(t)
        \/ Look \/ Kernel

Spec == Init /\ [][Next]_vars /\ WF_vars(Look) /\ WF_vars(Kernel) /\ SF_vars(Deliver)
        /\ (\A t \in Others : WF_vars(KStart(t)) /\ WF_vars(Boot(t)))
        /\ \A t \in Threads : WF_vars(Going(t))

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
          /\ probe.st \in {"off", "look", "yes", "no", "sent", "arrived", "process", "lost",
                           "handled", "dropped"}
          /\ kern \in [Others -> {"none", "live", "ended"}]
          /\ booted \subseteq known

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

Own == probe.st # "process"

Kept == probe.st # "lost"

Handled == probe.st = "dropped" => Ending(probe.tid)

Reached == (probe.st = "sent") ~> (probe.st \in {"no", "handled", "dropped"})

NotReachReused == "reused" \notin past.saw
NotReachPassed == "passed" \notin past.saw
NotReachRefused == "refused" \notin past.saw
====
