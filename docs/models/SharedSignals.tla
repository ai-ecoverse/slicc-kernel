---- MODULE SharedSignals ----
(* A signal for a WASIX process that its first thread blocks stays pending for the process until
   a thread takes it, though the thread that could have taken it ends (#3013).

   The process has one pending word, in the first thread's header (word), and every other thread
   has its own (own). The kernel learns that a thread has ended from a message on that thread's
   channel, so it can hear a request of the first thread, which has joined the thread, before it.

   Raise is WasmProcess.routeBlocked. A thread that waits in a kernel call and doesn't block the
   signal is sure to deliver when the call returns, so the kernel hands the signal to it (parked
   to back: certainThread, killThread). Otherwise the signal stays in the process's word.
   Take: a thread at one of its calls or loop checks moves it from there to its own word with one
   atomic operation (takeShared) and runs the handler. Ask posts a call after such a look, and
   Arrive is the kernel receiving it, which looks once more (threadCalls, handShared), because
   the signal can come between the two. Return ends a call and Deliver is SignalGate.deliver after
   it. End is the point after which a thread delivers nothing: what its own word holds then is
   gone. A thread may end without another call after Boot, which is SignalGate.release; until
   then its startup calls deliver nothing. Heard is the kernel's endThread.

   Direct is a signal to the first thread alone (thread_signal with its tid: WasmProcess.threadKill
   to notifiers.onPending). It has its own word in the first thread's header (first), which only
   that thread reads and clears, so no other thread can take it (#3016).

   Main unblocks (Unblock: WasiSigmask.set) and handles what is pending before that returns, or
   handles it at its next call (MainTake). It blocks again with nothing pending.

   Mine: a signal sent to the first thread stays in one of its two words until that thread takes
   it.

   Kept: each signal that is owed (raised, not coalesced and not handled) is in the process's
   word, in the first thread's, or in that of a thread that has not ended, and handling one takes it from there. Shown:
   once every other thread has ended, it is in the process's word, so sigpending shows it and
   unblocking handles it. Woken: no thread that doesn't block the signal sits in a call that the
   kernel has while the signal is pending for the process.

   Broken: BrokenWord hands the signal to any thread the kernel has not heard the end of, as
   before #3013, and Shown and Kept fail; BrokenArrive doesn't look when a call arrives, and
   Woken fails; BrokenHold hands it to a thread that is still starting, which may end without
   delivering, and Kept fails; BrokenFirst puts a signal to the first thread into the process's
   word, as before #3016, and Mine fails. BrokenReachHanded and BrokenReachUnheard show that a signal is
   handed over, and that one is pending while the kernel has not heard that a thread ended.

   Bounds: two threads besides the first, neither of which blocks the signal, and three raises of
   one caught signal, to the process or to the first thread; raises coalesce. Left out: a signal that comes while the first thread is
   starting to block it, which waits for a thread's next call; sigwait, whose signals takeShared
   leaves alone (SAB_I_AWAITED); a signal without a handler, which the kernel acts on at once for
   a thread in a call and otherwise leaves to a thread or, after SHARED_DEFAULT_MS, takes back
   for one that has not ended; and the async host, whose threads take turns in one realm: the
   kernel leaves every signal in the word there, and a waiting thread takes it when the word
   changes (guarded in src/async/process-entry.ts).

   Code (compared with this model; `npm run models -- --stamp SharedSignals` after comparing
   again):
     src/kernel/process.ts WasmProcess.routeBlocked e0efd911
     src/kernel/process.ts WasmProcess.signalOutcome e8360fee
     src/kernel/process.ts WasmProcess.threadKill 1ae4bcf0
     src/kernel/host.ts notifiers 4d9c5c08
     src/kernel/host.ts takes 6b60cdf0
     src/kernel/host.ts certainThread dfc02ce7
     src/kernel/host.ts handShared e42d3e8f
     src/kernel/host.ts threadCalls 4af49f22
     src/kernel/host.ts threadCancel ec67f3e6
     src/kernel/host.ts killThread 693f6ddb
     src/realm/sync-sab-wire.ts threadPending 6eaa14cc
     src/realm/sync-sab-wire.ts sharedPending 0f8d1d37
     src/realm/sync-sab-wire.ts takeShared 9f890b89
     src/process/process-signals.ts SignalGate.share 5b164709
     src/process/process-signals.ts SignalGate.opens 357cc446
     src/process/process-signals.ts SignalGate.interrupt 90e108c3
     src/process/process-signals.ts SignalGate.deliver f8b0aaa8
     src/process/wasi/wasi-sigmask.ts WasiSigmask.set 95fa775c
     src/process/wasi/wasi-sigmask.ts WasiSigmask.adopt c54f09ec
     src/process/wasi/wasi-sigmask.ts WasiSigmask.take 35b42c53
     src/process/wasi/wasi-runtime.ts delivering 87aae60a
*)
EXTENDS Naturals, FiniteSets

CONSTANTS FixWord, FixArrive, FixHold, FixFirst

T == {2, 3}
MaxRaises == 3

VARIABLES word, own, st, heard, blocked, owed, raises, first, aimed
vars == <<word, own, st, heard, blocked, owed, raises, first, aimed>>
firsts == <<first, aimed>>

Init == /\ word = FALSE
        /\ own = [t \in T |-> FALSE]
        /\ st = [t \in T |-> "start"]
        /\ heard = [t \in T |-> FALSE]
        /\ blocked = TRUE
        /\ owed = 0
        /\ raises = 0
        /\ first = FALSE
        /\ aimed = FALSE

Go(t, to) == st' = [st EXCEPT ![t] = to]
Hold(t, held) == own' = [own EXCEPT ![t] = held]
One(b) == IF b THEN 1 ELSE 0

Sure(t) == st[t] = "parked" \/ (st[t] = "start" /\ ~FixHold) \/ (~heard[t] /\ ~FixWord)

Raise == /\ raises < MaxRaises
         /\ raises' = raises + 1
         /\ IF blocked /\ \E t \in T : Sure(t)
              THEN \E t \in T : /\ Sure(t)
                                /\ Hold(t, TRUE)
                                /\ owed' = owed + One(~own[t])
                                /\ IF st[t] = "parked" THEN Go(t, "back") ELSE UNCHANGED st
                                /\ UNCHANGED word
              ELSE word' = TRUE /\ owed' = owed + One(~word) /\ UNCHANGED <<own, st>>
         /\ UNCHANGED <<heard, blocked, first, aimed>>

Direct == /\ raises < MaxRaises
          /\ raises' = raises + 1
          /\ aimed' = TRUE
          /\ IF FixFirst
               THEN first' = TRUE /\ owed' = owed + One(~first) /\ UNCHANGED word
               ELSE word' = TRUE /\ owed' = owed + One(~word) /\ UNCHANGED first
          /\ UNCHANGED <<own, st, heard, blocked>>

Boot(t) == /\ st[t] = "start"
           /\ Go(t, "run")
           /\ UNCHANGED <<word, own, heard, blocked, owed, raises, firsts>>

Take(t) == /\ st[t] = "run"
           /\ own[t] \/ (word /\ blocked)
           /\ Hold(t, FALSE)
           /\ word' = (word /\ ~blocked)
           /\ owed' = owed - One(own[t]) - One(word /\ blocked)
           /\ UNCHANGED <<st, heard, blocked, raises, firsts>>

Ask(t) == /\ st[t] = "run" /\ ~own[t] /\ ~(word /\ blocked)
          /\ Go(t, "asking")
          /\ UNCHANGED <<word, own, heard, blocked, owed, raises, firsts>>

Arrive(t) == /\ st[t] = "asking"
             /\ IF FixArrive /\ word /\ blocked
                  THEN Go(t, "back") /\ Hold(t, TRUE) /\ word' = FALSE
                  ELSE Go(t, "parked") /\ UNCHANGED <<own, word>>
             /\ UNCHANGED <<heard, blocked, owed, raises, firsts>>

Return(t) == /\ st[t] = "parked"
             /\ Go(t, "back")
             /\ UNCHANGED <<word, own, heard, blocked, owed, raises, firsts>>

Deliver(t) == /\ st[t] = "back"
              /\ Go(t, "run")
              /\ Hold(t, FALSE)
              /\ owed' = owed - One(own[t])
              /\ UNCHANGED <<word, heard, blocked, raises, firsts>>

End(t) == /\ st[t] = "run"
          /\ Go(t, "ended")
          /\ UNCHANGED <<word, own, heard, blocked, owed, raises, firsts>>

Heard(t) == /\ st[t] = "ended" /\ ~heard[t]
            /\ heard' = [heard EXCEPT ![t] = TRUE]
            /\ UNCHANGED <<word, own, st, blocked, owed, raises, firsts>>

Unblock == /\ blocked
           /\ blocked' = FALSE
           /\ word' = FALSE
           /\ first' = FALSE
           /\ aimed' = FALSE
           /\ owed' = owed - One(word) - One(first)
           /\ UNCHANGED <<own, st, heard, raises>>

MainTake == /\ ~blocked /\ (word \/ first)
            /\ word' = FALSE
            /\ first' = FALSE
            /\ aimed' = FALSE
            /\ owed' = owed - One(word) - One(first)
            /\ UNCHANGED <<own, st, heard, blocked, raises>>

Block == /\ ~blocked /\ ~word /\ ~first
         /\ blocked' = TRUE
         /\ UNCHANGED <<word, own, st, heard, owed, raises, firsts>>

Going(t) == Boot(t) \/ Arrive(t) \/ Deliver(t) \/ Heard(t)

Next == \/ Raise \/ Direct \/ Unblock \/ MainTake \/ Block
        \/ \E t \in T : Going(t) \/ Take(t) \/ Ask(t) \/ Return(t) \/ End(t)

Spec == Init /\ [][Next]_vars /\ WF_vars(MainTake) /\ \A t \in T : WF_vars(Going(t))

TypeOK == /\ word \in BOOLEAN /\ blocked \in BOOLEAN /\ owed \in 0..MaxRaises
          /\ own \in [T -> BOOLEAN]
          /\ st \in [T -> {"start", "run", "asking", "parked", "back", "ended"}]
          /\ heard \in [T -> BOOLEAN]
          /\ raises \in 0..MaxRaises
          /\ first \in BOOLEAN /\ aimed \in BOOLEAN

Mine == aimed => (first \/ (word /\ ~FixFirst))

Kept == owed = One(word) + One(first) + Cardinality({t \in T : own[t] /\ st[t] # "ended"})

Shown == (owed > 0 /\ \A t \in T : st[t] = "ended") => (word \/ first)

Woken == ~(word /\ blocked /\ \E t \in T : st[t] = "parked")

NotReachHanded == \A t \in T : ~(st[t] = "back" /\ own[t])
NotReachUnheard == ~(word /\ \E t \in T : st[t] = "ended" /\ ~heard[t])
====
