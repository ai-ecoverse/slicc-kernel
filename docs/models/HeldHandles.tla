---- MODULE HeldHandles ----
(* With holdFiles in every kernel tab on the root (#2449, #2675, #2676, #2738), each descriptor a
   kernel opens for writing holds a readwrite-unsafe access handle on its file from open to close,
   so Chrome refuses anyone else a remove, move or createWritable of it. HoldingTabs covers what
   happens when a tab that doesn't hold shares the root: nobody holds then.

   Names P and Q, objects O (the file at P), N (a replacement). Kernel tabs K1 and K2 both hold.
   d1 (K1) and d2 (K2) write; with Readers, r2 (K2) only reads and holds nothing. With Dies, K2's
   tab may close; its handles end later (HoldEnd, 5 ms after its worker, 40 ms after its tab).
   With Hangs, K2 may stop answering while alive.

   One cooperative operation on P, by kind:
     move     K1 renames P to Q, or hides it for the unlinked keeper.
     rewrite  K1 writes a whole file back through createWritable.
     replace  bios rewrites P through requestRelease.
     remove   bios removes P through requestRelease.
   It asks the tabs (holdAsk, or requestRelease's ask): each tab blocks the path (FixBlock),
   drains its writes there and closes its handles on P (HeldFiles.pause), then answers. Once all
   answered (commit), the operation runs, then done or abort. FixTimeout: a tab that does not
   answer in Cap ticks makes it fail with EBUSY.
   On done: after a move, the released descriptors reopen at the new name (FixRetarget); after a
   rewrite, where they were; after a replace or remove, every descriptor on P is marked replaced
   and never reopens (FixStale). On abort, the released descriptors reopen where they were if
   their file is still there (FixReopen), or answer ESTALE.
   A rewrite swaps the file whole when its writable closes (FixSwap) instead of truncating and
   writing in place.
   FixHold: a descriptor holds its handle while open; without it, only for each write.
   A write past the end may wait for another tab's read of the file before it uses the handle
   (OpfsFs.lengthening, GrowRead). It stays a write in flight, which a pause drains, and the read
   waits for nothing here.

   With Page, the page or a service worker that does not ask removes or replaces P once: Chrome
   refuses it with NoModificationAllowedError while anyone holds a handle on the file.

   NoForeignWrite: a descriptor writes only its own file. HeldIntact: the page changes a file a
   writer holds open only inside a cooperative operation's window, when the handles are closed.
   The two documented limits are the configurations breaking HeldIntactStrict (no window) and
   HeldIntactReaders (readers too). NoStaleWhileValid: ESTALE only when the descriptor's file is
   gone from every name. NoSpuriousError: closing handles never fails a write in flight.
   AtomicRewrite: no file is ever seen half rewritten. WaitCapped: the requester's wait is capped.

   With Overlap, a second operation (op2, another tab's rename of P to R, or a local one racing the
   first) pauses every holder's handle on the file at P (its own pause, and holdAsk to the tabs),
   moves it once all have answered, and reopens them at R. A mover that doesn't ask, inside the
   first operation's window, is the documented limit above.
   FixQueue: a pause of a handle another operation has paused waits for that one to end
   (HeldFiles.pause queues on the file); without it, it counts the handle as paused and the first
   operation's end reopens it where it was, under the second's move.

   Bounds: one operation, two writes per descriptor, one page change.

   Code (compared with this model; `npm run models -- --stamp HeldHandles` after comparing again):
     src/fs/held-files.ts HeldFiles.hold 5bc4858f
     src/fs/held-files.ts HeldFiles.use a15c72c6
     src/fs/held-files.ts HeldFiles.pause ba2ca29a
     src/fs/held-files.ts HeldFiles.freed ddac57a8
     src/fs/opfs.ts OpfsFs.held c27441b5
     src/fs/opfs.ts OpfsFs.heldOnce 906f744f
     src/fs/opfs.ts OpfsFs.heldMove 9b3419d8
     src/fs/opfs.ts OpfsFs.peerPausing 4cf2a85d
     src/fs/opfs.ts OpfsFs.positionedAt 21e6d2a6
     src/fs/opfs.ts OpfsFs.pauseHolds bdd4bb54
     src/fs/remote.ts RemoteWatch.holdRelease 0efe1301
     src/fs/remote.ts RemoteWatch.holdAsked ecd62a7c
     src/launcher.ts Launcher.releasing 08b0fc21
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Dies, Hangs, Page, Readers, Kinds, Overlap,
          FixHold, FixBlock, FixRetarget, FixReopen, FixStale, FixTimeout, FixSwap, FixQueue

None == "none"
Names == {"P", "Q", "R"}
Objs == {"O", "N"}
Speakers == {"K1", "K2"}
Kernels == Speakers
Descs == {"d1", "d2", "r2"}
Kernel(d) == IF d = "d1" THEN "K1" ELSE "K2"
Writer(d) == d # "r2"
Initial == {"d1", "d2"} \cup (IF Readers THEN {"r2"} ELSE {})
Holding == IF FixHold THEN {"d1", "d2"} ELSE {}
Writes == 2
Cap == 2

VARIABLES at, ver, held, writable, D, alive, hung, rq, waited, ans, cans, tab, gate, rel, page, pw,
          ev, op2, p2
vars == <<at, ver, held, writable, D, alive, hung, rq, waited, ans, cans, tab, gate, rel, page, pw,
          ev, op2, p2>>
fsVars == <<at, ver, held, writable>>
tabVars == <<ans, cans, tab, gate, rel>>

Desc0(d) == [st |-> IF d \in Initial THEN "open" ELSE "closed", obj |-> "O", name |-> "P",
             h |-> IF d \in Initial \cap Holding THEN "O" ELSE None, stale |-> FALSE, n |-> 0]

Init ==
  /\ at = [n \in Names |-> IF n = "P" THEN "O" ELSE None]
  /\ ver = [o \in Objs |-> "v0"]
  /\ held = [o \in Objs |-> IF o = "O" THEN Initial \cap Holding ELSE {}]
  /\ writable = [o \in Objs |-> FALSE]
  /\ D = [d \in Descs |-> Desc0(d)]
  /\ alive = Kernels
  /\ hung = FALSE
  /\ rq = [st |-> "idle", kind |-> None, asked |-> {}, waits |-> {}, commit |-> FALSE,
           done |-> FALSE, abort |-> FALSE]
  /\ waited = 0
  /\ ans = [k \in Speakers |-> None]
  /\ cans = [k \in Speakers |-> None]
  /\ tab = [k \in Speakers |-> "idle"]
  /\ gate = [k \in Speakers |-> FALSE]
  /\ rel = [k \in Speakers |-> {}]
  /\ page = "idle"
  /\ pw = {}
  /\ ev = {}
  /\ op2 = "idle"
  /\ p2 = {}

Live(d) == Kernel(d) \in alive
IsOpen(d) == D[d].st \in {"open", "writing"}
Acts(k) == k \in alive /\ ~(hung /\ k = "K2")
Active == rq.st \in {"asking", "committing"}
Reachable(o) == \E n \in Names : at[n] = o
Writing(k) == \E d \in Descs : Kernel(d) = k /\ D[d].st = "writing"
Pending(k) == IF rq.st = "asking" THEN ans[k] = None ELSE cans[k] = None
Holders(o) == {d \in held[o] : Live(d)}

Look ==
  /\ rq.st = "idle"
  /\ \E kind \in Kinds :
       rq' = [rq EXCEPT !.st = "asking", !.kind = kind, !.asked = alive \cap Speakers,
                        !.waits = alive \cap Speakers]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, waited, tabVars, page, pw, ev>>

DropDead ==
  /\ Active
  /\ \E k \in rq.waits : k \notin alive /\ rq' = [rq EXCEPT !.waits = @ \ {k}]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, waited, tabVars, page, pw, ev>>

Tick ==
  /\ Active
  /\ \E k \in rq.waits : Pending(k)
  /\ waited < (IF FixTimeout THEN Cap ELSE Cap + 1)
  /\ waited' = waited + 1
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, rq, tabVars, page, pw, ev>>

Abort ==
  /\ rq' = [rq EXCEPT !.st = "aborted", !.abort = TRUE]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, waited, tabVars, page, pw, ev>>

Timeout ==
  /\ FixTimeout /\ Active /\ waited = Cap
  /\ \E k \in rq.waits : Pending(k)
  /\ Abort

Commit ==
  /\ rq.st = "asking"
  /\ \A k \in rq.waits : ans[k] = "ok"
  /\ rq' = [rq EXCEPT !.st = "committing", !.commit = TRUE]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, waited, tabVars, page, pw, ev>>

Released == rq.st = "committing" /\ \A k \in rq.waits : cans[k] = "ok"

Refused ==
  /\ Released
  /\ LET o == at["P"] IN IF o = None THEN TRUE ELSE Holders(o) # {} \/ writable[o]
  /\ Abort

Operate ==
  /\ Released
  /\ LET o == at["P"] IN
       /\ o # None /\ held[o] = {} /\ ~writable[o]
       /\ CASE rq.kind = "move" ->
                 /\ at' = [at EXCEPT !["P"] = None, !["Q"] = o]
                 /\ rq' = [rq EXCEPT !.st = "written"]
                 /\ UNCHANGED <<op2, p2, ver, writable>>
            [] rq.kind = "replace" ->
                 /\ at' = [at EXCEPT !["P"] = "N"]
                 /\ rq' = [rq EXCEPT !.st = "written"]
                 /\ UNCHANGED <<op2, p2, ver, writable>>
            [] rq.kind = "remove" ->
                 /\ at' = [at EXCEPT !["P"] = None]
                 /\ rq' = [rq EXCEPT !.st = "written"]
                 /\ UNCHANGED <<op2, p2, ver, writable>>
            [] OTHER ->
                 /\ rq' = [rq EXCEPT !.st = "writing"]
                 /\ IF FixSwap
                    THEN writable' = [writable EXCEPT ![o] = TRUE] /\ UNCHANGED ver
                    ELSE ver' = [ver EXCEPT ![o] = "torn"] /\ UNCHANGED writable
                 /\ UNCHANGED at
  /\ UNCHANGED <<op2, p2, held, D, alive, hung, waited, tabVars, page, pw, ev>>

Swapped ==
  /\ rq.st = "writing"
  /\ ver' = [ver EXCEPT !["O"] = "v1"]
  /\ writable' = [writable EXCEPT !["O"] = FALSE]
  /\ rq' = [rq EXCEPT !.st = "written"]
  /\ UNCHANGED <<op2, p2, at, held, D, alive, hung, waited, tabVars, page, pw, ev>>

Finish ==
  /\ rq.st = "written"
  /\ rq' = [rq EXCEPT !.st = "done", !.done = TRUE]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, waited, tabVars, page, pw, ev>>

Block(k) ==
  /\ Acts(k) /\ k \in rq.asked /\ tab[k] = "idle"
  /\ tab' = [tab EXCEPT ![k] = "blocking"]
  /\ gate' = [gate EXCEPT ![k] = FixBlock]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, rq, waited, ans, cans, rel, page, pw, ev>>

Answer(k) ==
  /\ Acts(k) /\ tab[k] = "blocking" /\ ~Writing(k)
  /\ FixQueue => \A d \in Descs : Kernel(d) = k => d \notin p2
  /\ LET o == at["P"]
         R == {d \in Descs : Kernel(d) = k /\ D[d].h # None /\ D[d].h = o}
     IN /\ D' = [d \in Descs |-> IF d \in R THEN [D[d] EXCEPT !.h = None] ELSE D[d]]
        /\ held' = IF o = None THEN held ELSE [held EXCEPT ![o] = @ \ R]
        /\ rel' = [rel EXCEPT ![k] = R]
  /\ ans' = [ans EXCEPT ![k] = "ok"]
  /\ tab' = [tab EXCEPT ![k] = "acked"]
  /\ UNCHANGED <<op2, p2, at, ver, writable, alive, hung, rq, waited, cans, gate, page, pw, ev>>

Committed(k) ==
  /\ Acts(k) /\ rq.commit /\ tab[k] = "acked"
  /\ cans' = [cans EXCEPT ![k] = "ok"]
  /\ tab' = [tab EXCEPT ![k] = "committed"]
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, hung, rq, waited, ans, gate, rel, page, pw, ev>>

Reopened(d, n) ==
  IF at[n] = D[d].obj THEN [D[d] EXCEPT !.name = n, !.h = at[n]]
  ELSE [D[d] EXCEPT !.h = None, !.stale = TRUE]

Ended(k, D2) ==
  /\ D' = D2
  /\ held' = [o \in Objs |-> (held[o] \ {d \in Descs : Kernel(d) = k})
                             \cup {d \in Descs : Kernel(d) = k /\ D2[d].h = o}]
  /\ tab' = [tab EXCEPT ![k] = "ended"]
  /\ gate' = [gate EXCEPT ![k] = FALSE]
  /\ UNCHANGED <<op2, p2, at, ver, writable, alive, hung, rq, waited, ans, cans, rel, page, pw, ev>>

Done(k) ==
  /\ Acts(k) /\ rq.done /\ tab[k] = "committed"
  /\ Ended(k, [d \in Descs |->
       CASE rq.kind = "move" /\ d \in rel[k] ->
              IF FixRetarget THEN Reopened(d, "Q") ELSE Reopened(d, D[d].name)
         [] rq.kind = "rewrite" /\ d \in rel[k] -> Reopened(d, D[d].name)
         [] rq.kind \in {"replace", "remove"} /\ Kernel(d) = k /\ IsOpen(d)
              /\ D[d].name = "P" /\ D[d].obj = "O" ->
              IF FixStale \/ d \notin rel[k] THEN [D[d] EXCEPT !.h = None, !.stale = TRUE]
              ELSE [D[d] EXCEPT !.h = at["P"]]
         [] OTHER -> D[d]])

Aborted(k) ==
  /\ Acts(k) /\ rq.abort /\ tab[k] \in {"blocking", "acked", "committed"}
  /\ Ended(k, [d \in Descs |->
       IF d \in rel[k] /\ tab[k] \in {"acked", "committed"} /\ FixReopen
       THEN Reopened(d, D[d].name)
       ELSE D[d]])

Blocked(d) == Kernel(d) \in Speakers /\ gate[Kernel(d)]

WriteStart(d) ==
  /\ Live(d) /\ Writer(d) /\ D[d].st = "open" /\ D[d].n < Writes /\ ~Blocked(d)
  /\ d \notin p2
  /\ LET o == at[D[d].name] IN
       CASE D[d].stale ->
              /\ ev' = ev \cup {<<d, "stale", Reachable(D[d].obj)>>}
              /\ D' = [D EXCEPT ![d].n = @ + 1]
              /\ UNCHANGED held
         [] D[d].h # None ->
              /\ D' = [D EXCEPT ![d].st = "writing"]
              /\ UNCHANGED <<op2, p2, held, ev>>
         [] o = None ->
              /\ ev' = ev \cup {<<d, "stale", Reachable(D[d].obj)>>}
              /\ D' = [D EXCEPT ![d].n = @ + 1, ![d].stale = TRUE]
              /\ UNCHANGED held
         [] OTHER ->
              /\ ~writable[o]
              /\ D' = [D EXCEPT ![d].st = "writing", ![d].h = o]
              /\ held' = [held EXCEPT ![o] = @ \cup {d}]
              /\ UNCHANGED ev
  /\ UNCHANGED <<op2, p2, at, ver, writable, alive, hung, rq, waited, tabVars, page, pw>>

Keeps(d) == FixHold /\ Kernel(d) \in Speakers

WriteCommit(d) ==
  /\ Live(d) /\ D[d].st = "writing"
  /\ ev' = ev \cup {<<d, "w", D[d].h>>}
  /\ IF Keeps(d)
     THEN D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1] /\ UNCHANGED held
     ELSE /\ D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1, ![d].h = None]
          /\ held' = [held EXCEPT ![D[d].h] = @ \ {d}]
  /\ UNCHANGED <<op2, p2, at, ver, writable, alive, hung, rq, waited, tabVars, page, pw>>

Close(d) ==
  /\ Live(d) /\ D[d].st = "open"
  /\ D' = [D EXCEPT ![d].st = "done", ![d].h = None]
  /\ held' = IF D[d].h = None THEN held ELSE [held EXCEPT ![D[d].h] = @ \ {d}]
  /\ UNCHANGED <<op2, p2, at, ver, writable, alive, hung, rq, waited, tabVars, page, pw, ev>>

OpenOn(o, ds) == {d \in ds : Kernel(d) \in Speakers /\ Live(d) /\ IsOpen(d) /\ ~D[d].stale
                             /\ D[d].obj = o}

PageChange(to) ==
  /\ Page /\ page = "idle"
  /\ LET o == at["P"] IN
       IF o # None /\ (held[o] # {} \/ writable[o])
       THEN page' = "refused" /\ UNCHANGED <<op2, p2, at, pw>>
       ELSE /\ page' = "wrote"
            /\ at' = [at EXCEPT !["P"] = to]
            /\ pw' = {[writers |-> OpenOn(o, {"d1", "d2"}), readers |-> OpenOn(o, {"r2"}),
                       window |-> \E k \in Speakers : tab[k] \in {"acked", "committed"}]}
  /\ UNCHANGED <<op2, p2, ver, held, writable, D, alive, hung, rq, waited, tabVars, ev>>

Die ==
  /\ Dies /\ "K2" \in alive
  /\ alive' = alive \ {"K2"}
  /\ gate' = [gate EXCEPT !["K2"] = FALSE]
  /\ UNCHANGED <<op2, p2, fsVars, D, hung, rq, waited, ans, cans, tab, rel, page, pw, ev>>

HoldEnd ==
  /\ "K2" \notin alive
  /\ \E o \in Objs : \E d \in held[o] : Kernel(d) = "K2"
  /\ held' = [o \in Objs |-> {d \in held[o] : Kernel(d) # "K2"}]
  /\ UNCHANGED <<op2, p2, at, ver, writable, D, alive, hung, rq, waited, tabVars, page, pw, ev>>

Hang ==
  /\ Hangs /\ ~hung /\ "K2" \in alive
  /\ hung' = TRUE
  /\ UNCHANGED <<op2, p2, fsVars, D, alive, rq, waited, tabVars, page, pw, ev>>

PausedBy1(d) == d \in rel[Kernel(d)] /\ tab[Kernel(d)] \in {"acked", "committed"}

Op2Start ==
  /\ Overlap /\ op2 = "idle"
  /\ op2' = "pausing"
  /\ UNCHANGED <<at, ver, held, writable, D, alive, hung, rq, waited, ans, cans, tab, gate, rel,
                 page, pw, ev, p2>>

Op2Pause(d) ==
  /\ op2 = "pausing" /\ Live(d) /\ d \notin p2 /\ D[d].obj = "O" /\ D[d].st = "open"
  /\ \/ /\ D[d].h # None /\ D[d].h = at["P"]
        /\ D' = [D EXCEPT ![d].h = None]
        /\ held' = [held EXCEPT ![D[d].h] = @ \ {d}]
     \/ /\ ~FixQueue /\ PausedBy1(d)
        /\ UNCHANGED <<D, held>>
  /\ p2' = p2 \cup {d}
  /\ UNCHANGED <<at, ver, writable, alive, hung, rq, waited, ans, cans, tab, gate, rel, page, pw,
                 ev, op2>>

Op2Move ==
  /\ op2 = "pausing" /\ at["P"] = "O" /\ held["O"] = {} /\ ~writable["O"]
  /\ \A d \in Descs : Live(d) /\ Writer(d) /\ D[d].st = "open" /\ D[d].obj = "O" => d \in p2
  /\ at' = [at EXCEPT !["P"] = None, !["R"] = "O"]
  /\ op2' = "moved"
  /\ UNCHANGED <<ver, held, writable, D, alive, hung, rq, waited, ans, cans, tab, gate, rel, page,
                 pw, ev, p2>>

Op2End ==
  /\ op2 \in {"pausing", "moved"}
  /\ LET n == IF op2 = "moved" THEN "R" ELSE "P"
         D2 == [d \in Descs |-> IF d \in p2 /\ Live(d) /\ D[d].st = "open" /\ ~PausedBy1(d)
                                THEN Reopened(d, n) ELSE D[d]]
     IN /\ D' = D2
        /\ held' = [o \in Objs |-> {d \in Descs : (d \in held[o] \/ (d \in p2 /\ D2[d].h = o))}]
  /\ op2' = "done"
  /\ p2' = {}
  /\ UNCHANGED <<at, ver, writable, alive, hung, rq, waited, ans, cans, tab, gate, rel, page, pw,
                 ev>>

Settled ==
  /\ op2 \in {"idle", "done"}
  /\ rq.st \in {"done", "aborted", "refused"}
  /\ \A k \in Speakers : ~Acts(k) \/ tab[k] \in {"idle", "ended"}
  /\ \A d \in Descs : D[d].st # "writing" \/ ~Live(d)

Idle == Settled /\ UNCHANGED vars

Next ==
  \/ Look \/ DropDead \/ Tick \/ Timeout \/ Commit \/ Refused \/ Operate \/ Swapped \/ Finish
  \/ Die \/ HoldEnd \/ Hang \/ \E to \in {"N", None} : PageChange(to)
  \/ Op2Start \/ Op2Move \/ Op2End \/ \E d \in Descs : Op2Pause(d)
  \/ \E k \in Speakers : Block(k) \/ Answer(k) \/ Committed(k) \/ Done(k) \/ Aborted(k)
  \/ \E d \in Descs : WriteStart(d) \/ WriteCommit(d) \/ Close(d)
  \/ Idle

Spec == Init /\ [][Next]_vars

Wrote(d, o) == <<d, "w", o>> \in ev
NoForeignWrite == \A d \in {"d1", "d2"} : \A o \in Objs : Wrote(d, o) => o = D[d].obj
HeldIntact == \A w \in pw : w.writers = {} \/ w.window
HeldIntactStrict == \A w \in pw : w.writers = {}
HeldIntactReaders == \A w \in pw : w.writers \cup w.readers = {} \/ w.window
NoStaleWhileValid == \A e \in ev : e[2] = "stale" => ~e[3]
NoSpuriousError == \A e \in ev : e[2] # "eio"
AtomicRewrite == \A o \in Objs : ver[o] # "torn"
WaitCapped == waited <= Cap

NotReachPageRefused == page # "refused"
NotReachMoved == ~(rq.kind = "move" /\ rq.st = "done" /\ D["d2"].name = "Q" /\ D["d2"].h = "O")
NotReachRewritten == ~(rq.kind = "rewrite" /\ rq.st = "done" /\ ver["O"] = "v1")
NotReachReplacedStale == ~\E d \in {"d1", "d2"} : <<d, "stale", FALSE>> \in ev
NotReachReopenedOnAbort ==
  ~(rq.st = "aborted" /\ tab["K1"] = "ended" /\ rel["K1"] # {} /\ D["d1"].h = "O")
NotReachDeadHoldEnd == ~(rq.st = "done" /\ "K2" \notin alive /\ "K2" \in rq.asked)
====
