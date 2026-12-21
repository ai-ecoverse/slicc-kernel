---- MODULE LoopSignals ----
(* A caught signal reaches a WASIX thread that spins in a loop making no WASI calls (#2730), and
   a disposition reaches the kernel before sigaction returns (#2742).

   The program installs a handler (Install: slicc.sigaction_set records it; with FixReturn,
   Return is the same call reporting it through SignalGate.reportDispositions before it returns,
   as the Emscripten hooks do, Module.sliccKernel.sigaction with glue and env.slicc_sigaction_js
   run by the kernel), may make one WASI call before its loop (Call: the delivering import wrapper, which
   reports dispositions through SignalGate.report and delivers what is pending), blocks and
   unblocks the signal once (Block, Unblock: WasiSigmask.set, which delivers on unblock), and
   then loops for ever. An Asyncify rewind calls no import but the one it resumes, so the mask
   changes only while the driver is idle. With Checks, an instrumented module counts loop iterations in a local
   (Code.open) and, every N of them, leaves the loop to call slicc.loop_check (Code.close),
   which is loopCheck: when the Asyncify driver is idle it breathes (Async: in the JSPI host the
   header is a mirror that messages update, and only a macrotask lets them in), catches up the
   dynamic linker, and calls SignalGate.interrupt, which reports dispositions and delivers the
   signals that are pending and not blocked. Rewind models an Asyncify rewind that runs the loop
   header again with the driver not idle.

   The kernel (Raise, killThread) sets the pending bit when the reported disposition catches the
   signal or the thread blocks it, and otherwise takes the default action (killed). In the async
   host the bit reaches the program as a message (inflight) that is applied when the program
   breathes or makes a WASI call; in the sync host the program reads the shared header at once.

   InstalledNotDefault: once sigaction has returned, a raise never takes the default action.
   NotLost: a signal the kernel accepted is pending, in flight or was handled once; coalesced
   raises count once. NeverWhileBlocked: no handler runs while the signal is blocked.
   NoRewindDelivery: no handler runs during an Asyncify rewind. CaughtNotDefault: once the
   program has passed a loop check after installing its handler, a raise never takes the
   default action. Delivered: a pending or in-flight signal is eventually handled unless a later
   raise killed the program, with weak fairness for each of the program's steps (it unblocks
   what it blocked and a rewind ends) and none for the kernel, which need never raise.

   Configurations: LoopSignals (sync host) and LoopSignalsAsync (JSPI host) hold. Broken:
   BrokenChecks is a module without loop checks, today's behaviour, and Delivered fails;
   BrokenBreathe drops the macrotask in the JSPI host; BrokenMask delivers regardless of the
   mask; BrokenIdle polls during a rewind; BrokenReport leaves dispositions unreported at a
   loop check, for a sigaction that doesn't report (FixReturn FALSE, today's Emscripten
   program without the hook); BrokenReturn returns from sigaction before reporting.

   Bounds: one thread, one signal, two raises, one WASI call before the loop, one block and
   unblock, one rewind, a check every two iterations. Threads, timers and the kernel's choice
   of a thread for a process-directed signal are left out: each thread has its own header and
   gate, and the kernel's choice is unchanged by this change.

   Code (compared with this model; `npm run models -- --stamp LoopSignals` after comparing
   again):
     src/process/wasi/wasi-runtime.ts loopCheck 256e2996
     src/async/jspi.ts breathe 24573fcb
     src/process/process-signals.ts SignalGate.interrupt b7dc6f65
     src/process/process-signals.ts SignalGate.report 280b0e34
     src/process/process-signals.ts SignalGate.deliver 7a835c59
     src/process/wasi/wasi-sigmask.ts WasiSigmask.set 3b512761
     src/process/wasi/loop-checks.ts Code.open 0e208e26
     src/process/wasi/loop-checks.ts Code.close ccb9d3d6
     src/kernel/host.ts killThread 18d88cc3
     src/process/process-signals.ts SignalGate.reportDispositions 9c03138b
     src/process/wasi/wasi-host.ts WasiHost.sliccImports 09d1ea12
     src/process/emscripten/proc.ts procImports 69153362
     src/process/process-children.ts createProcessKernel 2bcae27d
*)
EXTENDS Naturals

CONSTANTS Async, Checks, FixBreathe, FixMask, FixIdle, FixReport, FixReturn

N == 2
MaxRaises == 2

VARIABLES pc, disp, reported, blocked, pending, inflight, iter, due, phase, accepted,
          handled, raises, killed, calls, blocks, rewinds, polled, wrong

vars == <<pc, disp, reported, blocked, pending, inflight, iter, due, phase, accepted, handled,
          raises, killed, calls, blocks, rewinds, polled, wrong>>

Init == /\ pc = "start"
        /\ disp = "default"
        /\ reported = "default"
        /\ blocked = FALSE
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

Running == pc # "start" /\ ~killed

Pumped == IF inflight THEN TRUE ELSE pending

Deliver(seen, masked) ==
  IF seen /\ (~blocked \/ ~masked) /\ disp = "handler"
    THEN /\ handled' = handled + 1
         /\ pending' = FALSE
         /\ wrong' = wrong \cup (IF blocked THEN {"blocked"} ELSE {})
                           \cup (IF phase = "rewind" THEN {"rewind"} ELSE {})
    ELSE /\ pending' = seen
         /\ UNCHANGED <<handled, wrong>>

Install == /\ pc = "start"
           /\ pc' = IF FixReturn THEN "installing" ELSE "call"
           /\ disp' = "handler"
           /\ UNCHANGED <<reported, blocked, pending, inflight, iter, due, phase, accepted,
                          handled, raises, killed, calls, blocks, rewinds, polled, wrong>>

Return == /\ pc = "installing" /\ ~killed
          /\ pc' = "call"
          /\ reported' = disp
          /\ UNCHANGED <<disp, blocked, pending, inflight, iter, due, phase, accepted, handled,
                         raises, killed, calls, blocks, rewinds, polled, wrong>>

Call == /\ pc = "call" /\ ~killed
        /\ pc' = "loop"
        /\ calls' = calls + 1
        /\ reported' = disp
        /\ inflight' = FALSE
        /\ Deliver(Pumped, TRUE)
        /\ UNCHANGED <<disp, blocked, iter, due, phase, accepted, raises, killed, blocks,
                       rewinds, polled>>

Skip == /\ pc = "call" /\ ~killed
        /\ pc' = "loop"
        /\ UNCHANGED <<disp, reported, blocked, pending, inflight, iter, due, phase, accepted,
                       handled, raises, killed, calls, blocks, rewinds, polled, wrong>>

Iterate == /\ pc = "loop" /\ ~killed /\ ~due
           /\ iter' = (iter + 1) % N
           /\ due' = (Checks /\ (iter + 1) % N = 0)
           /\ UNCHANGED <<pc, disp, reported, blocked, pending, inflight, phase, accepted,
                          handled, raises, killed, calls, blocks, rewinds, polled, wrong>>

Poll == /\ due /\ ~killed
        /\ due' = FALSE
        /\ IF phase = "idle" \/ ~FixIdle
             THEN /\ reported' = IF FixReport THEN disp ELSE reported
                  /\ polled' = (polled \/ disp = "handler")
                  /\ IF Async /\ ~FixBreathe
                       THEN /\ inflight' = inflight
                            /\ Deliver(pending, FixMask)
                       ELSE /\ inflight' = FALSE
                            /\ Deliver(Pumped, FixMask)
             ELSE UNCHANGED <<reported, polled, inflight, pending, handled, wrong>>
        /\ UNCHANGED <<pc, disp, blocked, iter, phase, accepted, raises, killed, calls, blocks,
                       rewinds>>

Block == /\ Running /\ phase = "idle" /\ ~blocked /\ blocks = 0
         /\ blocked' = TRUE
         /\ blocks' = 1
         /\ UNCHANGED <<pc, disp, reported, pending, inflight, iter, due, phase, accepted,
                        handled, raises, killed, calls, rewinds, polled, wrong>>

Unblock == /\ Running /\ phase = "idle" /\ blocked
           /\ blocked' = FALSE
           /\ IF pending /\ disp = "handler"
                THEN /\ handled' = handled + 1
                     /\ pending' = FALSE
                ELSE UNCHANGED <<pending, handled>>
           /\ UNCHANGED <<pc, disp, reported, inflight, iter, due, phase, accepted, raises,
                          killed, calls, blocks, rewinds, polled, wrong>>

Rewind == /\ pc = "loop" /\ ~killed /\ phase = "idle" /\ rewinds = 0
          /\ phase' = "rewind"
          /\ rewinds' = 1
          /\ UNCHANGED <<pc, disp, reported, blocked, pending, inflight, iter, due, accepted,
                         handled, raises, killed, calls, blocks, polled, wrong>>

Rewound == /\ phase = "rewind"
           /\ phase' = "idle"
           /\ UNCHANGED <<pc, disp, reported, blocked, pending, inflight, iter, due, accepted,
                          handled, raises, killed, calls, blocks, rewinds, polled, wrong>>

Raise == /\ Running /\ raises < MaxRaises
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
                        rewinds, polled, wrong>>

Program == Install \/ Return \/ Call \/ Skip \/ Iterate \/ Poll \/ Unblock \/ Rewound

Next == Program \/ Block \/ Rewind \/ Raise

Spec == Init /\ [][Next]_vars /\ WF_vars(Install) /\ WF_vars(Return) /\ WF_vars(Call \/ Skip)
        /\ WF_vars(Iterate) /\ WF_vars(Poll) /\ WF_vars(Unblock) /\ WF_vars(Rewound)

TypeOK == /\ pc \in {"start", "installing", "call", "loop"}
          /\ disp \in {"default", "handler"}
          /\ reported \in {"default", "handler"}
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

CaughtNotDefault == killed => ~polled

InstalledNotDefault == killed => pc \in {"start", "installing"}

Delivered == (pending \/ inflight) ~> (killed \/ (~pending /\ ~inflight))
====
