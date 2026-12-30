---- MODULE EndProgram ----
(* A killed program that ignores its kill and every error stops, and its end is told once it has.

   One program that never ends by itself: it calls the kernel again whatever a call answers, or
   (Loops) it does no more than reject promises in a loop. The kernel kills it, waits for it in
   vain, lets go of all it holds, closes its link and tells its worker to stop. A call may be on
   its way at any of these points.

   Program: Ask sends a call and leaves the thread to its event loop until Answer brings the
   kernel's answer. Reject is a rejected promise without a handler: Node calls JavaScript for it,
   and Handled is the return from there. On the async host (Link) the program learns from a
   message that the link is closed (SeeClose), which comes after every answer sent before it.
   From then on a call never settles (Park: createAsyncTransport). Without FixWait it fails at
   once: the program runs on without ever going back to the event loop. A worker whose program
   is parked has nothing left to wait for and ends (Idle).

   Kernel: Kill marks the program killed. Finish is finish in spawnWasmProcess after the grace:
   the call side is ended and what the program held is let go. It closes the link, then Tell is
   the first worker.terminate(). Take is Node acting on it: the thread ends, but a stop that
   arrives between Reject and Handled is lost (nodejs/node#67770). Again tells the worker once
   more after a pause, up to Tries times in all, and GiveUp warns and names the program
   (endWorker). Report settles the program's end (Exit.start).

   Inline: the program shares the kernel's thread, so there is no worker to stop and the kernel
   can only take a step while the program has left the thread.

   Free: once the kernel has finished with the program, it holds nothing. Honest: with a
   worker of its own, its end is told only when that worker is gone or the warning is out. On the
   kernel's thread it is told at once, and all that the program still does is to park. Late: no
   call that the kernel gets after Finish has an effect. Ends: a killed program is gone, parked or
   named in the warning. Told: its end is told. Leaves: after the link is closed the thread is
   free again.

   The kernel's timers get their turn among the calls of a program on its thread (SF of Finish).

   Guards, each with the Broken configuration that leaves it out:
     FixAgain, BrokenAgain: the worker is told again. Without it one lost stop leaves the program
       running for ever.
     FixWait, BrokenWait: a call after the close waits. Without it a program on the kernel's
       thread never lets the kernel go on.
     FixReport, BrokenReport: the end waits for the worker. Without it the end is told while the
       program still runs.
     FixSide, BrokenSide: the kernel's side of the calls is ended at Finish. Without it a call
       that was on its way takes effect after the program let go of what it held.
   BrokenReachLost and BrokenReachWarned show that a stop is lost and that the warning is reached.

   Configurations: EndProgram is the async host with a worker of its own, EndProgramInline the
   async host on the kernel's thread, EndProgramLoop a JS program on the default host.

   Left out: a program that ends by itself; its threads, which the same steps stop; a call that
   the kernel had begun before Finish (WasmProcess.die has those); and a program on the kernel's
   thread that never leaves it while it is alive, which nothing can stop.

   Code (compared with this model; `npm run models -- --stamp EndProgram` after comparing again):
     src/node/worker-end.ts stopped 3b2e7b76
     src/node/worker-end.ts ended 4bef0926
     src/node/worker-end.ts endWorker 014ade5c
     src/kernel/host.ts EndingWorkers.end c3206783
     src/kernel/host.ts EndingWorkers.gone c961634a
     src/kernel/host.ts Exit.start 08fbf6ed
     src/async/remote-worker.ts KernelSide.syscall 9744b4a2
     src/async/remote-worker.ts KernelSide.end 6c584ab3
     src/async/node-host.ts threadOpen fc8b3688
     src/async/transport.ts createAsyncTransport f65ecd36
     src/async/transport.ts Mirrors.end 360e42e2
*)
EXTENDS Naturals

CONSTANTS Link, Inline, Loops, Tries, FixAgain, FixWait, FixReport, FixSide

VARIABLES prog, call, link, kernel, stop, told, worker, held, late, warned
vars == <<prog, call, link, kernel, stop, told, worker, held, late, warned>>

Init ==
  /\ prog = "runs"
  /\ call = "none"
  /\ link = "open"
  /\ kernel = "live"
  /\ stop = FALSE
  /\ told = 0
  /\ worker = TRUE
  /\ held = TRUE
  /\ late = FALSE
  /\ warned = FALSE

Away == prog \in {"asked", "parked"}
Turn == ~Inline \/ Away

Ask ==
  /\ worker /\ prog = "runs" /\ ~Loops /\ link # "closed"
  /\ prog' = "asked" /\ call' = "sent"
  /\ UNCHANGED <<link, kernel, stop, told, worker, held, late, warned>>

Serve ==
  /\ Turn /\ call = "sent"
  /\ call' = IF kernel = "live" \/ kernel = "killed" THEN "answered" ELSE "dropped"
  /\ late' = (late \/ (kernel \notin {"live", "killed"} /\ ~FixSide))
  /\ UNCHANGED <<prog, link, kernel, stop, told, worker, held, warned>>

Answer ==
  /\ worker /\ prog = "asked" /\ call = "answered"
  /\ prog' = "runs" /\ call' = "none"
  /\ UNCHANGED <<link, kernel, stop, told, worker, held, late, warned>>

SeeClose ==
  /\ worker /\ prog = "asked" /\ link = "closing" /\ call # "answered"
  /\ link' = "closed" /\ call' = "none"
  /\ prog' = IF FixWait THEN "parked" ELSE "runs"
  /\ UNCHANGED <<kernel, stop, told, worker, held, late, warned>>

Reject ==
  /\ worker /\ prog = "runs" /\ (Loops \/ link = "closed")
  /\ prog' = "rejects"
  /\ UNCHANGED <<call, link, kernel, stop, told, worker, held, late, warned>>

Handled ==
  /\ worker /\ prog = "rejects"
  /\ prog' = "runs"
  /\ UNCHANGED <<call, link, kernel, stop, told, worker, held, late, warned>>

Idle ==
  /\ worker /\ prog = "parked" /\ ~Inline
  /\ worker' = FALSE
  /\ UNCHANGED <<prog, call, link, kernel, stop, told, held, late, warned>>

Kill ==
  /\ Turn /\ kernel = "live"
  /\ kernel' = "killed"
  /\ UNCHANGED <<prog, call, link, stop, told, worker, held, late, warned>>

Finish ==
  /\ Turn /\ kernel = "killed"
  /\ kernel' = "finished" /\ held' = FALSE
  /\ link' = IF Link THEN "closing" ELSE link
  /\ UNCHANGED <<prog, call, stop, told, worker, late, warned>>

Tell ==
  /\ Turn /\ ~Inline /\ kernel = "finished" /\ told = 0
  /\ told' = 1 /\ stop' = TRUE
  /\ UNCHANGED <<prog, call, link, kernel, worker, held, late, warned>>

Take ==
  /\ worker /\ stop
  /\ stop' = FALSE
  /\ worker' = (prog = "rejects")
  /\ UNCHANGED <<prog, call, link, kernel, told, held, late, warned>>

Again ==
  /\ FixAgain /\ worker /\ ~stop /\ told \in 1..(Tries - 1)
  /\ told' = told + 1 /\ stop' = TRUE
  /\ UNCHANGED <<prog, call, link, kernel, worker, held, late, warned>>

GiveUp ==
  /\ FixAgain /\ worker /\ ~stop /\ told = Tries /\ ~warned
  /\ warned' = TRUE
  /\ UNCHANGED <<prog, call, link, kernel, stop, told, worker, held, late>>

Over == ~worker \/ warned
Report ==
  /\ Turn /\ kernel = "finished" /\ (Inline \/ told > 0)
  /\ Inline \/ Over \/ ~FixReport
  /\ kernel' = "reported"
  /\ UNCHANGED <<prog, call, link, stop, told, worker, held, late, warned>>

Program == Ask \/ Answer \/ SeeClose \/ Reject \/ Handled \/ Idle
Steps == Serve \/ Finish \/ Tell \/ Take \/ Again \/ GiveUp \/ Report
Next == Program \/ Kill \/ Steps

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Program) /\ WF_vars(Serve) /\ SF_vars(Finish) /\ WF_vars(Tell) /\ WF_vars(Take)
  /\ WF_vars(Again) /\ WF_vars(GiveUp) /\ WF_vars(Report)

TypeOK ==
  /\ prog \in {"runs", "asked", "rejects", "parked"}
  /\ call \in {"none", "sent", "answered", "dropped"}
  /\ link \in {"open", "closing", "closed"}
  /\ kernel \in {"live", "killed", "finished", "reported"}
  /\ told \in 0..Tries
  /\ {stop, worker, held, late, warned} \subseteq BOOLEAN

Free == kernel \in {"finished", "reported"} => ~held
Honest == (kernel = "reported" /\ ~Inline) => Over
Late == ~late

Ends == (kernel = "killed") ~> (~worker \/ warned \/ prog = "parked")
Told == (kernel = "killed") ~> (kernel = "reported")
Leaves == (link = "closed") ~> (~worker \/ Away)

NeverLost == ~(worker /\ told > 0 /\ ~stop)
NeverWarned == ~warned
====
