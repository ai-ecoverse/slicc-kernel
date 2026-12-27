---- MODULE ThreadDispositions ----
(* A disposition set by sigaction on any thread of a WASIX process reaches the kernel before
   sigaction returns, and a report from another thread never overwrites it with an older one
   (#2747).

   Threads (T, the main thread 1 and a pthread 2) call sigaction (Set) and make other kernel
   calls (Report). libc writes its own table and calls slicc.sigaction_set in the same call, so
   the model takes them as one step that sets prog, the process's disposition. With FixShared,
   every thread's WasiSignals keeps its dispositions in the process's shared ids words
   (WasiSignals.share, mainThreads and runWasiThread): WasiSignals.disposition updates them and
   bumps a version under the words' lock (WasiSignals.locked), and the thread then reports
   through its own SignalGate before sigaction returns. WasiSignals.register, which every thread
   calls when it starts, bumps the version too, like a Set that changes nothing. Without
   FixShared, today's behaviour, a pthread's sigaction_set has no WasiSignals and returns
   ENOSYS, so only prog changes, and a pthread reports nothing (masks: () => null).

   A report (SignalGate.report through WasiSignals.hookedMasks) happens when the version is
   not the one this thread last read (seen): it takes a snapshot of the words and their
   version under the lock (Snap; without FixLock it reads the words, then the version, and a
   Set can come between: SnapWords, SnapVersion), and sends sig-mask with the version as seq
   (Send). A new thread's gate is held until its instance is ready (#2953), so what register
   bumped is reported from then on; the model lets any thread report at any time.
   Messages from different threads reach the kernel in any order: each thread has its
   own channel. The kernel (Apply: WasmProcess.signalSyscall) takes a message only when its seq
   is newer than the last one it took (FixSeq; without it, every message in arrival order). In
   the sync host a thread waits for the kernel's answer (Answered); in the async host (Async)
   the message is posted and the thread goes on, and its threads take turns in one realm, which
   the model over-approximates by letting them interleave at every step.

   With Fork the process is a forked child (#2974). The kernel starts it with its parent's
   dispositions, before any report (kseq 0). Its own words start at the default with version 0
   and get the parent's when the image is restored (Release: WasiSignals.restore, then
   SignalGate.release), which bumps the version, so the first report after it goes out. Until
   then the gate is held (FixHold) and reports nothing, whatever the words say. StartReport is a
   startup call without that hold, whose report would carry the fresh words with a newer version
   than the kernel's. WasiSignals answers no masks that early, so for WASIX the hold is a second
   guard; an Emscripten image does answer then (LoopSignals has that case). The child starts
   with one thread, and no thread runs its code before Release.

   Reached: once a thread's sigaction has returned and no sigaction came after it, the kernel
   has the disposition it set, or in the async host a message carrying it is still on its way.
   Consistent: the kernel's disposition is the one of the version it took. Settled: when no
   message is in flight and no thread is reporting, the kernel has the process's disposition.

   Configurations: ThreadDispositions (sync host) and ThreadDispositionsAsync (async host) hold,
   and so do ThreadDispositionsFork and ThreadDispositionsForkAsync for a forked child. Broken:
   BrokenHold reports the fresh words during startup, and Settled fails; BrokenShared is today's
   pthread, and Reached and Settled fail; BrokenSeq has the kernel take every report in arrival
   order, so an older report from the other thread overwrites a newer one; BrokenLock reads the
   words outside the lock, so a report can carry a version newer than its disposition.

   Bounds: two threads, two sigactions each, one signal, three dispositions, one startup report.
   Delivery, signal masks and the defaults bits are left out: defaults only clear the kernel's
   inherited ignore bits, and the kernel applies them from every message, older or not.

   Code (compared with this model; `npm run models -- --stamp ThreadDispositions` after
   comparing again):
     src/process/wasi/wasi-signals.ts WasiSignals.share adbf4a90
     src/process/wasi/wasi-signals.ts WasiSignals.register 9db58578
     src/process/wasi/wasi-signals.ts WasiSignals.disposition a69f8328
     src/process/wasi/wasi-signals.ts WasiSignals.hookedMasks cabb26c0
     src/process/wasi/wasi-signals.ts WasiSignals.locked 0835f88c
     src/process/wasi/wasi-signals.ts WasiSignals.restore 913726da
     src/process/process-signals.ts SignalGate.constructor b0c481ac
     src/process/process-signals.ts SignalGate.release 1a69de18
     src/kernel/process.ts WasmProcess.dispose ce4e4207
     src/process/process-signals.ts SignalGate.report e8eaf78e
     src/kernel/process.ts WasmProcess.signalSyscall 0cd6a530
     src/process/wasi/wasi-runtime.ts mainThreads 59bc5d74
     src/process/wasi/wasi-runtime.ts runWasiThread 457b5351
*)
EXTENDS Naturals

CONSTANTS Async, FixShared, FixSeq, FixLock, Fork, FixHold

T == {1, 2}
D == {"default", "ignore", "handler"}
K == 2
MaxVer == 6

VARIABLES prog, disp, ver, hist, pc, seen, out, acts, returned, latest, msgs, kseq, kdisp, up

vars == <<prog, disp, ver, hist, pc, seen, out, acts, returned, latest, msgs, kseq, kdisp,
          up>>

Parent == IF Fork THEN {"ignore", "handler"} ELSE {"default"}

Shares(t) == FixShared \/ t = 1

Init == /\ prog \in Parent
        /\ up = ~Fork
        /\ disp = "default"
        /\ ver = 0
        /\ hist = [v \in 0..MaxVer |-> IF v = 0 THEN prog ELSE "default"]
        /\ pc = [t \in T |-> "idle"]
        /\ seen = [t \in T |-> 0]
        /\ out = [t \in T |-> [seq |-> 0, d |-> "default", sig |-> FALSE]]
        /\ acts = [t \in T |-> 0]
        /\ returned = [t \in T |-> FALSE]
        /\ latest = 0
        /\ msgs = {}
        /\ kseq = 0
        /\ kdisp = prog

StartReport == /\ ~up /\ ~FixHold /\ ver = 0
               /\ ver' = 1
               /\ pc' = [pc EXCEPT ![1] = "snap"]
               /\ UNCHANGED <<prog, disp, hist, seen, out, acts, returned, latest, msgs, kseq,
                              kdisp, up>>

Release == /\ ~up /\ pc[1] = "idle"
           /\ up' = TRUE
           /\ disp' = prog
           /\ ver' = ver + 1
           /\ hist' = [hist EXCEPT ![ver + 1] = prog]
           /\ UNCHANGED <<prog, pc, seen, out, acts, returned, latest, msgs, kseq, kdisp>>

Set(t, d) == /\ up /\ pc[t] = "idle" /\ acts[t] < K
             /\ prog' = d
             /\ acts' = [acts EXCEPT ![t] = acts[t] + 1]
             /\ latest' = t
             /\ IF Shares(t)
                  THEN /\ disp' = d
                       /\ ver' = ver + 1
                       /\ hist' = [hist EXCEPT ![ver + 1] = d]
                       /\ pc' = [pc EXCEPT ![t] = "snap"]
                       /\ out' = [out EXCEPT ![t].sig = TRUE]
                       /\ returned' = [returned EXCEPT ![t] = FALSE]
                  ELSE /\ returned' = [returned EXCEPT ![t] = TRUE]
                       /\ UNCHANGED <<disp, ver, hist, pc, out>>
             /\ UNCHANGED <<seen, msgs, kseq, kdisp, up>>

Report(t) == /\ up /\ pc[t] = "idle" /\ Shares(t) /\ ver # seen[t]
             /\ pc' = [pc EXCEPT ![t] = "snap"]
             /\ out' = [out EXCEPT ![t].sig = FALSE]
             /\ UNCHANGED <<prog, disp, ver, hist, seen, acts, returned, latest, msgs, kseq,
                            kdisp, up>>

Snap(t) == /\ pc[t] = "snap" /\ FixLock
           /\ seen' = [seen EXCEPT ![t] = ver]
           /\ out' = [out EXCEPT ![t].seq = ver, ![t].d = disp]
           /\ pc' = [pc EXCEPT ![t] = "send"]
           /\ UNCHANGED <<prog, disp, ver, hist, acts, returned, latest, msgs, kseq, kdisp, up>>

SnapWords(t) == /\ pc[t] = "snap" /\ ~FixLock
                /\ out' = [out EXCEPT ![t].d = disp]
                /\ pc' = [pc EXCEPT ![t] = "version"]
                /\ UNCHANGED <<prog, disp, ver, hist, seen, acts, returned, latest, msgs, kseq,
                               kdisp, up>>

SnapVersion(t) == /\ pc[t] = "version"
                  /\ seen' = [seen EXCEPT ![t] = ver]
                  /\ out' = [out EXCEPT ![t].seq = ver]
                  /\ pc' = [pc EXCEPT ![t] = "send"]
                  /\ UNCHANGED <<prog, disp, ver, hist, acts, returned, latest, msgs, kseq,
                                 kdisp, up>>

Send(t) == /\ pc[t] = "send"
           /\ msgs' = msgs \cup {[from |-> t, seq |-> out[t].seq, d |-> out[t].d]}
           /\ IF Async
                THEN /\ pc' = [pc EXCEPT ![t] = "idle"]
                     /\ returned' = [returned EXCEPT ![t] = out[t].sig]
                ELSE /\ pc' = [pc EXCEPT ![t] = "wait"]
                     /\ UNCHANGED returned
           /\ UNCHANGED <<prog, disp, ver, hist, seen, out, acts, latest, kseq, kdisp, up>>

Answered(t) == /\ pc[t] = "wait"
               /\ \A m \in msgs : m.from # t
               /\ pc' = [pc EXCEPT ![t] = "idle"]
               /\ returned' = [returned EXCEPT ![t] = out[t].sig]
               /\ UNCHANGED <<prog, disp, ver, hist, seen, out, acts, latest, msgs, kseq,
                              kdisp, up>>

Apply(m) == /\ msgs' = msgs \ {m}
            /\ IF ~FixSeq \/ m.seq > kseq
                 THEN /\ kseq' = m.seq
                      /\ kdisp' = m.d
                 ELSE UNCHANGED <<kseq, kdisp>>
            /\ UNCHANGED <<prog, disp, ver, hist, pc, seen, out, acts, returned, latest, up>>

Next == \/ StartReport \/ Release
        \/ \E t \in T, d \in D : Set(t, d)
        \/ \E t \in T : Report(t) \/ Snap(t) \/ SnapWords(t) \/ SnapVersion(t) \/ Send(t)
                        \/ Answered(t)
        \/ \E m \in msgs : Apply(m)

Spec == Init /\ [][Next]_vars

TypeOK == /\ prog \in D
          /\ disp \in D
          /\ ver \in 0..MaxVer
          /\ pc \in [T -> {"idle", "snap", "version", "send", "wait"}]
          /\ seen \in [T -> 0..MaxVer]
          /\ acts \in [T -> 0..K]
          /\ returned \in [T -> BOOLEAN]
          /\ latest \in {0} \cup T
          /\ kseq \in 0..MaxVer
          /\ kdisp \in D
          /\ up \in BOOLEAN

Reached == \A t \in T :
             (returned[t] /\ latest = t)
               => \/ kdisp = prog
                  \/ Async /\ \E m \in msgs : m.seq = ver /\ m.d = prog

Consistent == kdisp = hist[kseq]

Settled == (msgs = {} /\ \A t \in T : pc[t] = "idle") => kdisp = prog
====
