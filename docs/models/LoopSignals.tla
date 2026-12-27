---- MODULE LoopSignals ----
(* A caught signal reaches a WASIX thread that spins in a loop making no WASI calls (#2730), and
   a disposition reaches the kernel before sigaction returns (#2742).

   The program installs a handler (Install: slicc.sigaction_set records it; with FixReturn,
   Return is the same call reporting it through SignalGate.reportDispositions before it returns,
   as the Emscripten hooks do, Module.sliccKernel.sigaction with glue and env.slicc_sigaction_js
   run by the kernel), may make one WASI call before its loop (Call: the delivering import
   wrapper, which reports dispositions through SignalGate.report and delivers what is pending),
   blocks and unblocks the signal once (Block, Unblock: WasiSigmask.set, which delivers on
   unblock), and then loops for ever. An Asyncify rewind calls no import but the one it resumes,
   so the mask changes only while the driver is idle. With Checks, an instrumented module counts
   loop iterations in a local (Code.open) and, every N of them, leaves the loop to call
   slicc.loop_check (Code.close), which is loopCheck: when the Asyncify driver is idle it
   breathes (Async: in the JSPI host the header is a mirror that messages update, and only a
   macrotask lets them in), catches up the dynamic linker, and calls SignalGate.interrupt, which
   reports dispositions and delivers the signals that are pending and not blocked. Rewind models
   an Asyncify rewind that runs the loop header again with the driver not idle.

   With Fork the program is a forked child (#2974) whose parent catches the signal and may block
   it. The kernel starts it with the parent's dispositions (FixStart, WasmProcess.dispose) and
   mask. Until its memory is restored, the image that makes the startup calls has no handler
   (StartCall). SignalGate therefore starts held: it neither reports nor delivers until release
   (FixHold), which comes just before the fork's rewind (Release). The gate's last report
   (last) starts as none, not default, so that the first report always goes out (FixFirst): a
   child that goes back to the default first (Reset) reports a change from what the kernel was
   started with, not from the default. An ignored signal takes the same path as a caught one:
   the kernel drops it by the same dispositions, and only a wrong report could lose the ignore.

   The kernel (Raise, killThread) sets the pending bit when the reported disposition catches the
   signal or the thread blocks it, and otherwise takes the default action (killed). In the async
   host the bit reaches the program as a message (inflight) that is applied when the program
   breathes or makes a WASI call; in the sync host the program reads the shared header at once.

   InstalledNotDefault: once sigaction has returned, and in a forked child from the start until
   it goes back to the default, a raise never takes the default action. ResetReported: once a
   forked child has gone back to the default, the kernel knows.
   NotLost: a signal the kernel accepted is pending, in flight or was acted on once, by the
   handler or, after Reset, by the default action; coalesced raises count once.
   NeverWhileBlocked: no handler runs while the signal is blocked.
   NoRewindDelivery: no handler runs during an Asyncify rewind. CaughtNotDefault: once the
   program has passed a loop check after installing its handler, a raise never takes the
   default action. Delivered: a pending or in-flight signal is eventually handled unless a later
   raise killed the program, with weak fairness for each of the program's steps (it unblocks
   what it blocked and a rewind ends) and none for the kernel, which need never raise.

   Configurations: LoopSignals (sync host) and LoopSignalsAsync (JSPI host) hold, and so do
   LoopSignalsFork and LoopSignalsForkAsync for a forked child. Broken: BrokenHold delivers
   during startup, to an image without the handler, and NotLost fails; BrokenHoldReport is the
   same gate, whose startup report tells the kernel that nothing is caught, and
   InstalledNotDefault fails; BrokenStart starts the child with every signal at its default, as
   before #2974; BrokenFirst starts the last report as default, and the kernel never hears of
   Reset; BrokenChecks is a module without loop checks, today's behaviour, and Delivered fails;
   BrokenBreathe drops the macrotask in the JSPI host; BrokenMask delivers regardless of the
   mask; BrokenIdle polls during a rewind; BrokenReport leaves dispositions unreported at a loop
   check, for a sigaction that doesn't report (FixReturn FALSE, today's Emscripten program
   without the hook); BrokenReturn returns from sigaction before reporting.

   Bounds: one thread, one signal, two raises, one startup call, one WASI call before the loop,
   one block and unblock, one reset in a forked child, one rewind, a check every two iterations.
   Threads, timers and the kernel's choice of a thread for a process-directed signal are left
   out: each thread has its own header and gate, and the kernel's choice is unchanged by this
   change.

   Code (compared with this model; `npm run models -- --stamp LoopSignals` after comparing
   again):
     src/process/wasi/wasi-runtime.ts loopCheck 256e2996
     src/async/jspi.ts breathe 24573fcb
     src/process/process-signals.ts SignalGate.interrupt b7dc6f65
     src/process/process-signals.ts SignalGate.report e8eaf78e
     src/process/process-signals.ts SignalGate.deliver bf303fa3
     src/process/process-signals.ts SignalGate.constructor 8ebc3495
     src/process/process-signals.ts SignalGate.release 78aac027
     src/kernel/process.ts WasmProcess.dispose ce4e4207
     src/process/wasi/wasi-signals.ts WasiSignals.restore 913726da
     src/process/process-runtime.ts runWithFlush e7b58feb
     src/process/emscripten/fork.ts EmFork.child d5551ce0
     src/process/wasi/wasi-sigmask.ts WasiSigmask.set 3b512761
     src/process/wasi/loop-checks.ts Code.open 0e208e26
     src/process/wasi/loop-checks.ts Code.close ccb9d3d6
     src/kernel/host.ts killThread 18d88cc3
     src/process/process-signals.ts SignalGate.reportDispositions 9c03138b
     src/process/wasi/wasi-host.ts WasiHost.sliccImports edde55aa
     src/process/emscripten/proc.ts procImports 9e2c3c36
     src/process/process-children.ts createProcessKernel 2fdc8033
*)
EXTENDS Naturals

CONSTANTS Async, Checks, FixBreathe, FixMask, FixIdle, FixReport, FixReturn, Fork, FixStart,
          FixHold, FixFirst

N == 2
MaxRaises == 2

VARIABLES pc, disp, reported, blocked, pending, inflight, iter, due, phase, accepted,
          handled, raises, killed, calls, blocks, rewinds, polled, wrong, last, starts, reset

vars == <<pc, disp, reported, blocked, pending, inflight, iter, due, phase, accepted, handled,
          raises, killed, calls, blocks, rewinds, polled, wrong, last, starts, reset>>

fork == <<starts, reset>>

Init == /\ pc = IF Fork THEN "startup" ELSE "start"
        /\ disp = "default"
        /\ reported = IF Fork /\ FixStart THEN "handler" ELSE "default"
        /\ last = IF Fork /\ FixFirst THEN "none" ELSE "default"
        /\ blocked \in IF Fork THEN BOOLEAN ELSE {FALSE}
        /\ starts = 0
        /\ reset = FALSE
        /\ pending = FALSE
        /\ inflight = FALSE
        /\ iter = 0
        /\ due = FALSE
        /\ phase = "idle"
        /\ accepted = 0
        /\ handled = 0
        /\ raises = 0
        /\ killed = FALSE
        /\ calls = 0
        /\ blocks = 0
        /\ rewinds = 0
        /\ polled = FALSE
        /\ wrong = {}

Alive == pc # "start" /\ ~killed

Running == Alive /\ pc # "startup"

Tell(d) == IF d # last
             THEN reported' = d /\ last' = d
             ELSE UNCHANGED <<reported, last>>

Pumped == IF inflight THEN TRUE ELSE pending

Deliver(seen, masked) ==
  IF seen /\ (~blocked \/ ~masked)
    THEN /\ handled' = handled + 1
         /\ pending' = FALSE
         /\ killed' = (disp = "default")
         /\ wrong' = wrong \cup (IF blocked THEN {"blocked"} ELSE {})
                           \cup (IF phase = "rewind" THEN {"rewind"} ELSE {})
    ELSE /\ pending' = seen
         /\ UNCHANGED <<handled, wrong, killed>>

StartCall == /\ pc = "startup" /\ ~killed /\ starts = 0
             /\ starts' = 1
             /\ inflight' = FALSE
             /\ IF FixHold
                  THEN /\ pending' = Pumped
                       /\ UNCHANGED <<reported, last>>
                  ELSE /\ pending' = (Pumped /\ blocked)
                       /\ Tell(disp)
             /\ UNCHANGED <<pc, disp, blocked, iter, due, phase, accepted, handled, raises,
                            killed, calls, blocks, rewinds, polled, wrong, reset>>

Release == /\ pc = "startup" /\ ~killed
           /\ pc' = "call"
           /\ disp' = "handler"
           /\ phase' = "rewind"
           /\ UNCHANGED <<reported, blocked, pending, inflight, iter, due, accepted, handled,
                          raises, killed, calls, blocks, rewinds, polled, wrong, last,
                          fork>>

Reset == /\ Fork /\ pc = "call" /\ ~killed /\ phase = "idle" /\ ~reset
         /\ reset' = TRUE
         /\ disp' = "default"
         /\ Tell("default")
         /\ UNCHANGED <<pc, blocked, pending, inflight, iter, due, phase, accepted, handled,
                        raises, killed, calls, blocks, rewinds, polled, wrong, starts>>

Install == /\ pc = "start"
           /\ pc' = IF FixReturn THEN "installing" ELSE "call"
           /\ disp' = "handler"
           /\ UNCHANGED <<reported, blocked, pending, inflight, iter, due, phase, accepted,
                          handled, raises, killed, calls, blocks, rewinds, polled, wrong, last,
                          fork>>

Return == /\ pc = "installing" /\ ~killed
          /\ pc' = "call"
          /\ Tell(disp)
          /\ UNCHANGED <<disp, blocked, pending, inflight, iter, due, phase, accepted, handled,
                         raises, killed, calls, blocks, rewinds, polled, wrong, fork>>

Call == /\ pc = "call" /\ ~killed /\ phase = "idle"
        /\ pc' = "loop"
        /\ calls' = calls + 1
        /\ Tell(disp)
        /\ inflight' = FALSE
        /\ Deliver(Pumped, TRUE)
        /\ UNCHANGED <<disp, blocked, iter, due, phase, accepted, raises, blocks, rewinds,
                       polled, fork>>

Skip == /\ pc = "call" /\ ~killed /\ phase = "idle"
        /\ pc' = "loop"
        /\ UNCHANGED <<disp, reported, blocked, pending, inflight, iter, due, phase, accepted,
                       handled, raises, killed, calls, blocks, rewinds, polled, wrong, last,
                          fork>>

Iterate == /\ pc = "loop" /\ ~killed /\ ~due
           /\ iter' = (iter + 1) % N
           /\ due' = (Checks /\ (iter + 1) % N = 0)
           /\ UNCHANGED <<pc, disp, reported, blocked, pending, inflight, phase, accepted,
                          handled, raises, killed, calls, blocks, rewinds, polled, wrong, last,
                          fork>>

Poll == /\ due /\ ~killed
        /\ due' = FALSE
        /\ IF phase = "idle" \/ ~FixIdle
             THEN /\ IF FixReport THEN Tell(disp) ELSE UNCHANGED <<reported, last>>
                  /\ polled' = (polled \/ disp = "handler")
                  /\ IF Async /\ ~FixBreathe
                       THEN /\ inflight' = inflight
                            /\ Deliver(pending, FixMask)
                       ELSE /\ inflight' = FALSE
                            /\ Deliver(Pumped, FixMask)
             ELSE UNCHANGED <<reported, last, polled, inflight, pending, handled, wrong, killed>>
        /\ UNCHANGED <<pc, disp, blocked, iter, phase, accepted, raises, calls, blocks, rewinds,
                       fork>>

Block == /\ Running /\ phase = "idle" /\ ~blocked /\ blocks = 0
         /\ blocked' = TRUE
         /\ blocks' = 1
         /\ UNCHANGED <<pc, disp, reported, pending, inflight, iter, due, phase, accepted,
                        handled, raises, killed, calls, rewinds, polled, wrong, last,
                          fork>>

Unblock == /\ Running /\ phase = "idle" /\ blocked
           /\ blocked' = FALSE
           /\ IF pending
                THEN /\ handled' = handled + 1
                     /\ pending' = FALSE
                     /\ killed' = (disp = "default")
                ELSE UNCHANGED <<pending, handled, killed>>
           /\ UNCHANGED <<pc, disp, reported, inflight, iter, due, phase, accepted, raises,
                          calls, blocks, rewinds, polled, wrong, last,
                          fork>>

Rewind == /\ pc = "loop" /\ ~killed /\ phase = "idle" /\ rewinds = 0
          /\ phase' = "rewind"
          /\ rewinds' = 1
          /\ UNCHANGED <<pc, disp, reported, blocked, pending, inflight, iter, due, accepted,
                         handled, raises, killed, calls, blocks, polled, wrong, last,
                          fork>>

Rewound == /\ phase = "rewind"
           /\ phase' = "idle"
           /\ UNCHANGED <<pc, disp, reported, blocked, pending, inflight, iter, due, accepted,
                          handled, raises, killed, calls, blocks, rewinds, polled, wrong, last,
                          fork>>

Raise == /\ Alive /\ raises < MaxRaises
         /\ raises' = raises + 1
         /\ IF reported = "handler" \/ blocked
              THEN /\ accepted' = IF pending \/ inflight THEN accepted ELSE accepted + 1
                   /\ IF Async
                        THEN /\ inflight' = ~pending
                             /\ UNCHANGED pending
                        ELSE /\ pending' = TRUE
                             /\ UNCHANGED inflight
                   /\ UNCHANGED killed
              ELSE /\ killed' = TRUE
                   /\ UNCHANGED <<accepted, pending, inflight>>
         /\ UNCHANGED <<pc, disp, reported, blocked, iter, due, phase, handled, calls, blocks,
                        rewinds, polled, wrong, last,
                          fork>>

Program == StartCall \/ Release \/ Reset \/ Install \/ Return \/ Call \/ Skip
           \/ Iterate \/ Poll \/ Unblock \/ Rewound

Next == Program \/ Block \/ Rewind \/ Raise

Spec == Init /\ [][Next]_vars /\ WF_vars(Release)
        /\ WF_vars(Install) /\ WF_vars(Return)
        /\ WF_vars(Call \/ Skip) /\ WF_vars(Iterate) /\ WF_vars(Poll)
        /\ WF_vars(Unblock) /\ WF_vars(Rewound)

TypeOK == /\ pc \in {"start", "startup", "installing", "call", "loop"}
          /\ disp \in {"default", "handler"}
          /\ reported \in {"default", "handler"}
          /\ last \in {"none", "default", "handler"}
          /\ starts \in 0..1
          /\ reset \in BOOLEAN
          /\ blocked \in BOOLEAN
          /\ pending \in BOOLEAN
          /\ inflight \in BOOLEAN
          /\ iter \in 0..(N - 1)
          /\ due \in BOOLEAN
          /\ phase \in {"idle", "rewind"}
          /\ accepted \in 0..MaxRaises
          /\ handled \in 0..MaxRaises
          /\ killed \in BOOLEAN
          /\ wrong \subseteq {"blocked", "rewind"}

NotLost == accepted = handled + (IF pending \/ inflight THEN 1 ELSE 0)

NeverWhileBlocked == "blocked" \notin wrong

NoRewindDelivery == "rewind" \notin wrong

CaughtNotDefault == killed /\ ~reset => ~polled

InstalledNotDefault == killed /\ ~reset => pc \in {"start", "installing"}

ResetReported == reset => reported = "default"

Delivered == (pending \/ inflight) ~> (killed \/ (~pending /\ ~inflight))
====
