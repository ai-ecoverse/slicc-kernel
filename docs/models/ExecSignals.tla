---- MODULE ExecSignals ----
(* A signal that comes around an exec goes to the new program, or to a thread of the old one that
   handled it, once and never to neither (#3072).

   The kernel runs an exec as a child process that takes the old program's place. The caller, the
   first thread or another one, asks for it (loading), and the kernel starts the new image
   (Adopt: WasmProcess.spawn to adoptExec) or refuses (Refuse). From Adopt on the kernel forwards
   each signal to the new image (WasmProcess.signalOutcome). The reply then reaches the caller
   (Reply: SignalGate.transport to replaced), which takes what is pending and sends it with its
   next request, proc-exec (Pass: SignalGate.handing, WasmProcess.awaitExec to passPending). It
   delivers nothing itself. After a refusal the caller delivers as before (Deliver).

   A pending signal is in one of three words: the process's (word), the calling thread's own
   (own), or the one for the first thread alone (first), which counts only while another thread
   calls exec; when the first thread calls it, first is an own word too. As on Linux, the new
   program gets what was pending for the process and for the calling thread, and what was pending
   only for a thread that the exec ends is dropped. Another thread may take the process's signal
   and handle it (OtherTake: takeShared) until the caller has taken it.

   Async is the JSPI host: the program has a mirror of the words, a raise travels to it as a
   message (wire, Arrive), and the kernel hears of a take only with a later request, so its own
   copy (kword) can be stale. Messages and replies keep their order, so what was raised before
   Adopt has arrived when the reply does.

   While the new image loads it is not there yet (image = "none"), its worker has been started (Try,
   "tries"), or the browser had no room for its memory (Full) and it waits for that ("waits"), to be
   tried once more (Again, "again"; MemoryRoom has who waits for whom). Report is the moment the old
   program's end is told. Until then the kernel ends an image that is under way (Cut: Start.end by
   ChildTable.endStarts, FixStart) and takes a waiting one out of the wait (Drop: BigMemories.freed,
   FixWait).

   Kill is the end of the old program while the new image loads, by SIGKILL, a default action or
   its CPU limit; the kernel then ends the new image (newKilled). KillIdle is SIGKILL for a program
   with no start under way, here after a refusal (idle). Whoever killed gets an answer (Answer:
   proc-kill by Launcher.kill). The end and the answer are set off in the same step, and each
   goes its way in turns of the kernel's event loop. WasmProcess.exit waits for the starts under way,
   so then either may be first. With none it must not wait (FixTurn): then the end is told before
   the answer, and a shell that killed a stopped job finds it dead (#3201). How many turns each takes
   is not in the model; that the end is first without the wait is what killed-job-report.test.mjs
   shows.

   Once the kernel has taken what the old program passed on, it ends that program's workers (Free:
   Lease.end by WasmProcess.awaitExec) and gives the parent the new image's status itself (Tell).
   Only an old program whose glue must still copy the new one's output keeps its worker
   (captured) and gives the status when it ends (TellWorker). KillNew is SIGKILL after that: the
   kernel ends the old program at once, and the end of the new image comes later. finish in
   spawnWasmProcess takes only the first status.

   Kept: a signal that was raised is in a word, on its way, taken, handled, merged with one that
   was already pending there, or dropped. Once: no signal is handled by both programs. Silent:
   the caller delivers nothing once the exec has succeeded. Dropped: only a signal for the first
   thread alone is dropped. Apart: the new program doesn't get such a signal. NoOrphan: no new
   image runs on when the old program was ended first. Together: once the old program's end is told,
   no new image is there, waits, or is tried. Reported: it is told. Settled: in the end each signal is handled,
   merged or dropped, unless the old program was ended. OneStatus: the parent gets one status, not
   two. Told: it gets one. InOrder: with no start under way, the answer to a kill doesn't come
   before the end is told. Answered: it comes.

   Broken: BrokenHand lets the caller deliver after the exec, as before #3072, and Silent fails;
   BrokenOwn leaves out the calling thread's own word, and Silent fails; BrokenFirst passes the
   first thread's word on as well, and Apart fails; BrokenCopy has the kernel pass on its own copy
   at Adopt rather than what the caller took, and Once fails on the async host; BrokenKill doesn't
   end the new image, and NoOrphan fails; BrokenStart tells the old program's end although the new
   image is there, and BrokenWait although it still waits for memory (killed while waiting for
   memory), and Together fails in both; BrokenEarly ends the old program's worker at Adopt, so
   what is pending there is never passed on, and Settled fails; BrokenTwice takes each status, and
   OneStatus fails; BrokenTurn waits a turn for no starts at all, as in 1.232.3, and InOrder fails;
   BrokenReachTake, BrokenReachForward, BrokenReachDrop, BrokenReachWait, BrokenReachFree and
   BrokenReachAnswer show that another thread can take a signal between Adopt
   and the reply, that one is forwarded there, that one is dropped, that a program is killed
   while its new image waits for memory, that one whose workers are gone gives its status, and that
   the answer may come first while a start is under way.

   Bounds: one exec, one signal number, three raises, one thread besides the caller that takes the
   process's signals. Left out: a signal the kernel has handed to another thread's own word, which
   that thread handles or, if it was sent to that thread, ends with it; dispositions and masks of
   the new image, which its start sets; interval timers; and stop signals.

   Code (compared with this model; `npm run models -- --stamp ExecSignals` after comparing
   again):
     src/process/process-signals.ts SignalGate.transport 1c781b4a
     src/process/process-signals.ts SignalGate.replaced c5ab739e
     src/process/process-signals.ts SignalGate.handing a9dc0eda
     src/kernel/process.ts WasmProcess.spawn 5a0a8db3
     src/kernel/process.ts WasmProcess.awaitExec e5df9568
     src/kernel/process.ts WasmProcess.passPending 0f4ebc75
     src/kernel/process.ts WasmProcess.adoptExec 13cdbf90
     src/kernel/process.ts WasmProcess.signalOutcome e8360fee
     src/kernel/children.ts Start.end c68bc1e3
     src/kernel/children.ts Start.mayTry ee310ccf
     src/kernel/children.ts ChildTable.starting 13a56060
     src/kernel/children.ts ChildTable.endStarts a3b9c6e7
     src/kernel/process.ts WasmProcess.die af8f57ac
     src/kernel/process.ts WasmProcess.exit 8c11543e
     src/launcher.ts Launcher.kill ce648f48
     src/launcher.ts Launcher.mayStart 938095e3
     src/launcher.ts Launcher.admitted 3e698e02
     src/kernel/wasm-memories.ts BigMemories.freed f8de96ee
     src/kernel/host.ts Lease.end 7eb7c96b
     src/kernel/host.ts notifiers 4d9c5c08
     src/realm/sync-sab-wire.ts takeShared 9f890b89
     src/process/wasi/wasix-process.ts WasixProcess.exec 62895b09
     src/process/emscripten/proc.ts execWait 7efd2d04
     src/process/process-children.ts createProcessKernel a6ce801d
*)
EXTENDS Naturals

CONSTANTS Async, FixHand, FixOwn, FixFirst, FixProgram, FixKill, FixLate, FixDone, FixStart, FixWait,
          FixTurn

MaxRaises == 3
Ids == 1..MaxRaises
Kinds == {"process", "own", "first"}

VARIABLES pc, word, own, first, kword, wire, taken, got, merged, dropped, aim, raises, killed,
          newKilled, wrong, seen, captured, freed, newEnded, done, heard, told, image, gone,
          idle, answered, early

reply == <<idle, answered, early>>
load == <<image, gone, reply>>
ends == <<captured, freed, newEnded, done, heard, told, load>>
vars == <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim, raises, killed,
          newKilled, wrong, seen, ends>>

Init == /\ pc = "loading"
        /\ word = 0 /\ own = 0 /\ first = 0 /\ kword = 0
        /\ wire = {} /\ taken = {} /\ got = {} /\ merged = {} /\ dropped = {}
        /\ aim = [i \in Ids |-> "none"]
        /\ raises = 0
        /\ killed = FALSE /\ newKilled = FALSE
        /\ wrong = FALSE
        /\ seen = {}
        /\ captured \in BOOLEAN
        /\ freed = FALSE /\ newEnded = FALSE /\ done = FALSE /\ heard = FALSE /\ told = 0
        /\ image = "none" /\ gone = FALSE
        /\ idle = FALSE /\ answered = FALSE /\ early = FALSE

Some(x) == IF x = 0 THEN {} ELSE {x}
By(ids, who) == {<<i, who>> : i \in ids}

Put(kind, i) ==
  /\ word' = IF kind = "process" /\ word = 0 THEN i ELSE word
  /\ own' = IF kind = "own" /\ own = 0 THEN i ELSE own
  /\ first' = IF kind = "first" /\ first = 0 THEN i ELSE first
  /\ merged' = merged \cup IF \/ kind = "process" /\ word # 0
                              \/ kind = "own" /\ own # 0
                              \/ kind = "first" /\ first # 0
                             THEN {i} ELSE {}

Raise(kind) ==
  LET i == raises + 1 IN
  /\ raises < MaxRaises /\ ~killed
  /\ pc \in {"loading", "failed"}
  /\ raises' = i
  /\ aim' = [aim EXCEPT ![i] = kind]
  /\ kword' = IF kind = "process" /\ kword = 0 THEN i ELSE kword
  /\ IF Async
       THEN wire' = wire \cup {<<kind, i>>} /\ UNCHANGED <<word, own, first, merged>>
       ELSE Put(kind, i) /\ UNCHANGED wire
  /\ UNCHANGED <<pc, taken, got, dropped, killed, newKilled, wrong, seen, ends>>

Forward ==
  LET i == raises + 1 IN
  /\ raises < MaxRaises /\ ~killed
  /\ pc \in {"adopted", "taken", "passed"} /\ ~newEnded
  /\ raises' = i
  /\ aim' = [aim EXCEPT ![i] = "process"]
  /\ got' = got \cup {<<i, "new">>}
  /\ seen' = seen \cup IF pc = "adopted" THEN {"forward"} ELSE {}
  /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, merged, dropped, killed, newKilled,
                 wrong, ends>>

Arrive == /\ ~killed
          /\ \E m \in wire : Put(m[1], m[2]) /\ wire' = wire \ {m}
          /\ UNCHANGED <<pc, kword, taken, got, dropped, aim, raises, killed, newKilled, wrong,
                         seen, ends>>

OtherTake == /\ word # 0 /\ ~killed /\ ~freed
             /\ got' = got \cup {<<word, "old">>}
             /\ word' = 0
             /\ seen' = seen \cup IF pc = "adopted" THEN {"take"} ELSE {}
             /\ UNCHANGED <<pc, own, first, kword, wire, taken, merged, dropped, aim, raises,
                            killed, newKilled, wrong, ends>>

Kill == /\ pc = "loading" /\ ~killed
        /\ killed' = TRUE
        /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim,
                       raises, newKilled, wrong, seen, ends>>

KillIdle == /\ pc = "failed" /\ ~killed
            /\ killed' = TRUE /\ idle' = TRUE
            /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim,
                           raises, newKilled, wrong, seen, captured, freed, newEnded, done, heard,
                           told, image, gone, answered, early>>

Answer == /\ killed /\ ~answered
          /\ FixTurn /\ idle => gone
          /\ answered' = TRUE /\ early' = (idle /\ ~gone)
          /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim,
                         raises, killed, newKilled, wrong, seen, captured, freed, newEnded, done,
                         heard, told, image, gone, idle>>

Adopt == /\ pc = "loading" /\ image \in {"tries", "again"}
         /\ pc' = "adopted"
         /\ newKilled' = (killed /\ FixKill)
         /\ freed' = (~FixLate /\ ~captured)
         /\ taken' = IF FixProgram THEN {} ELSE Some(IF Async THEN kword ELSE word)
         /\ word' = IF FixProgram \/ Async THEN word ELSE 0
         /\ UNCHANGED <<own, first, kword, wire, got, merged, dropped, aim, raises, killed,
                        wrong, seen, captured, newEnded, done, heard, told, load>>

Refuse == /\ pc = "loading" /\ ~killed /\ image \in {"none", "waits"}
          /\ image' = "none" /\ UNCHANGED gone
          /\ pc' = "failed"
          /\ UNCHANGED <<word, own, first, kword, wire, taken, got, merged, dropped, aim, raises,
                         killed, newKilled, wrong, seen, captured, freed, newEnded, done,
                         heard, told, reply>>

Reply ==
  LET mine == Some(own) \cup (IF FixProgram THEN Some(word) ELSE {})
      late == IF ~FixHand THEN mine ELSE IF ~FixOwn THEN Some(own) ELSE {}
  IN
  /\ pc = "adopted" /\ wire = {} /\ ~killed /\ ~freed
  /\ pc' = "taken"
  /\ got' = got \cup By(late, "old")
  /\ wrong' = (late # {})
  /\ taken' = taken \cup (mine \ late) \cup (IF FixFirst THEN {} ELSE Some(first))
  /\ dropped' = IF FixFirst THEN Some(first) ELSE {}
  /\ word' = 0 /\ own' = 0 /\ first' = 0
  /\ seen' = seen \cup IF FixFirst /\ first # 0 THEN {"drop"} ELSE {}
  /\ UNCHANGED <<kword, wire, merged, aim, raises, killed, newKilled, ends>>

Pass == /\ pc = "taken" /\ ~freed
        /\ pc' = "passed"
        /\ got' = got \cup By(taken, "new")
        /\ taken' = {}
        /\ UNCHANGED <<word, own, first, kword, wire, merged, dropped, aim, raises, killed,
                       newKilled, wrong, seen, ends>>

Deliver == /\ pc = "failed" /\ ~killed
           /\ {word, own, first} # {0}
           /\ got' = got \cup By(Some(word) \cup Some(own) \cup Some(first), "old")
           /\ word' = 0 /\ own' = 0 /\ first' = 0
           /\ UNCHANGED <<pc, kword, wire, taken, merged, dropped, aim, raises, killed,
                          newKilled, wrong, seen, ends>>

Free == /\ pc = "passed" /\ ~captured /\ ~freed
        /\ freed' = TRUE
        /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim,
                       raises, killed, newKilled, wrong, seen, captured, newEnded, done, heard,
                       told, load>>

NewEnd == /\ pc \in {"adopted", "taken", "passed"} /\ ~newEnded
          /\ newEnded' = TRUE
          /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim,
                         raises, killed, newKilled, wrong, seen, captured, freed, done, heard,
                         told, load>>

Finish == /\ told' = told + (IF done /\ FixDone THEN 0 ELSE 1)
          /\ done' = TRUE
          /\ UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim,
                         raises, killed, newKilled, wrong, seen, captured, freed, newEnded, load>>

Tell == /\ pc = "passed" /\ freed /\ newEnded /\ ~heard
        /\ heard' = TRUE
        /\ Finish

TellWorker == /\ pc = "passed" /\ captured /\ newEnded /\ ~heard
              /\ heard' = TRUE
              /\ Finish

KillNew == /\ pc = "passed" /\ ~done
           /\ UNCHANGED heard
           /\ Finish

Same == UNCHANGED <<pc, word, own, first, kword, wire, taken, got, merged, dropped, aim, raises,
                    killed, wrong, seen, captured, freed, newEnded, done, heard, told, reply>>
Image(from, to) == image = from /\ image' = to

Try == /\ pc = "loading" /\ (killed => ~FixStart) /\ Image("none", "tries")
       /\ Same /\ UNCHANGED <<newKilled, gone>>

Full == /\ pc = "loading" /\ Image("tries", "waits")
        /\ Same /\ UNCHANGED <<newKilled, gone>>

Again == /\ pc = "loading" /\ (killed => ~FixWait) /\ Image("waits", "again")
         /\ Same /\ UNCHANGED <<newKilled, gone>>

Cut == /\ killed /\ FixStart /\ image \in {"tries", "again"}
       /\ image' = "none" /\ newKilled' = (newKilled \/ pc # "loading")
       /\ Same /\ UNCHANGED gone

Drop == /\ killed /\ FixWait /\ Image("waits", "none")
        /\ Same /\ UNCHANGED <<newKilled, gone>>

Report == /\ killed /\ ~gone
          /\ FixStart => image \notin {"tries", "again"}
          /\ FixWait => image # "waits"
          /\ gone' = TRUE
          /\ Same /\ UNCHANGED <<newKilled, image>>

Next == \/ \E kind \in Kinds : Raise(kind)
        \/ Forward \/ Arrive \/ OtherTake \/ Kill \/ Adopt \/ Refuse \/ Reply \/ Pass \/ Deliver
        \/ Try \/ Full \/ Again \/ Cut \/ Drop \/ Report \/ KillIdle \/ Answer
        \/ Free \/ NewEnd \/ Tell \/ TellWorker \/ KillNew

Spec == Init /\ [][Next]_vars /\ WF_vars(Adopt \/ Refuse) /\ WF_vars(Try \/ Again)
        /\ WF_vars(Cut) /\ WF_vars(Drop) /\ WF_vars(Report) /\ WF_vars(Arrive) /\ WF_vars(Reply)
        /\ WF_vars(Pass) /\ WF_vars(Deliver) /\ WF_vars(Free) /\ WF_vars(Tell \/ TellWorker)
        /\ WF_vars(Answer)

Raised == 1..raises
Handled == {i \in Ids : <<i, "old">> \in got \/ <<i, "new">> \in got}
Waiting == Some(word) \cup Some(own) \cup Some(first) \cup {m[2] : m \in wire}

TypeOK == /\ pc \in {"loading", "adopted", "failed", "taken", "passed"}
          /\ {word, own, first, kword} \subseteq 0..MaxRaises
          /\ wire \subseteq Kinds \X Ids
          /\ taken \subseteq Ids /\ merged \subseteq Ids /\ dropped \subseteq Ids
          /\ got \subseteq Ids \X {"old", "new"}
          /\ raises \in 0..MaxRaises
          /\ {killed, newKilled, wrong, captured, freed, newEnded, done, heard, gone,
              idle, answered, early} \subseteq BOOLEAN
          /\ image \in {"none", "tries", "waits", "again"}
          /\ told \in 0..2

Kept == Raised \subseteq (Waiting \cup taken \cup Handled \cup merged \cup dropped)
Once == \A i \in Ids : ~(<<i, "old">> \in got /\ (<<i, "new">> \in got \/ i \in taken))
Silent == ~wrong
Dropped == \A i \in dropped : aim[i] = "first"
Apart == \A i \in Ids : <<i, "new">> \in got => aim[i] # "first"
NoOrphan == killed /\ pc \notin {"loading", "failed"} => newKilled

OneStatus == told <= 1
Together == gone => image = "none"
Reported == killed ~> gone
InOrder == ~early
Answered == killed ~> answered

Settled == <>[](killed \/ Raised = Handled \cup merged \cup dropped)
Told == (pc = "passed" /\ newEnded) ~> told >= 1

NotReachTake == "take" \notin seen
NotReachForward == "forward" \notin seen
NotReachFree == ~(freed /\ told = 1)
NotReachWait == ~(killed /\ image = "waits")
NotReachAnswer == ~(answered /\ ~gone)
NotReachDrop == "drop" \notin seen
====
