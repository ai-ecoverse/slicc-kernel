---- MODULE ReleaseRequest ----
(* A page or service worker that isn't a kernel (bios's installer, its integrity restore, its log
   rotation) replaces or removes a file in the kernel's OPFS tree and first asks every kernel tab
   on that root to let go of it (requestRelease, #2676). Chrome OPFS: a kernel descriptor names its
   file by path and writes through a handle it opens for each write.

   Tabs: K1 and K2 run kernels that speak the release protocol (they hold its marker lock); with
   Old, K0 runs an older kernel that doesn't. Each kernel tab has one descriptor (d1, d2, d0) open
   on P, which writes twice and may close, and K1 may open P again later (n1). With Dies, K2's tab
   may close at any point, losing its descriptor; with Hangs, K2 may stop answering while its tab
   stays alive.

   The requester (requestRelease):
     Look      queries the Web Locks: the kernel tabs alive and which of them hold the marker.
               FixOlder: a live tab without the marker refuses at once (NoModificationAllowedError).
     Ask       posts the ask with its own asker lock held.
     Hear      collects the answers; a tab whose alive lock is gone needs none (DropDead).
               Tick counts the wait; FixTimeout: at Cap ticks (timeoutMs) it gives up
               (TimeoutError) instead of waiting on. WaitCapped: no wait outlasts the cap.
     Write     once every live tab answered ok: removes P and writes N there (write()).
     Done      releases its asker lock (also when its page closes: Gone).
   A kernel tab that hears the ask (onRelease):
     Drain     FixDrain: waits for its descriptors' writes in flight on P to land.
     Mark      marks its descriptors on P replaced: from then on they answer ESTALE and never open
               P again (FixMark); holds new opens of P (FixGate) until the asker lock is released.
     Answer    posts ok.
   The gate ends when the asker lock is released (Done or Gone), never by a timer (FixLease).

   NoForeignWrite: a descriptor of a kernel that speaks the protocol writes only the file it
   opened. NoForeignWriteAll adds the older kernel's. Under Old, the requester refuses, so the
   older kernel's descriptor never meets the replacement either. NoStaleWhileUnasked: a
   descriptor answers ESTALE only after a tab marked it. A state with nothing left to do may
   stutter (Idle); any other state with no step is a deadlock, checked.

   Bounds: one path, one request, two writes per descriptor, one later open.

   Code (compared with this model; `npm run models -- --stamp ReleaseRequest` after comparing
   again):
     src/release.ts requestRelease a7a95748
     src/release.ts kernelTabs 0e738714
     src/release.ts answered 5ade56e4
     src/fs/remote.ts RemoteWatch.releaseAsked d9ea401a
     src/launcher.ts Launcher.releasing 6e72b2fc
     src/fs/unlinked.ts UnlinkedKeeper.hold 65004a56
     src/mount/mount-fs.ts HeldPaths.replace 5159dbbd
     src/kernel/vfs-file.ts VfsNodes.revoke f40b4f08
     src/kernel/process.ts WasmProcess.openNamed 3450b8a5
     src/realm/sync-fs-dispatch.ts keptOr 06f72901
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Old, Dies, Hangs, FixOlder, FixTimeout, FixDrain, FixMark, FixGate, FixLease

None == "none"
Objs == {"O", "N"}
Kernels == IF Old THEN {"K0", "K1", "K2"} ELSE {"K1", "K2"}
Speakers == {"K1", "K2"}
Descs == {"d0", "d1", "d2", "n1"}
Kernel(d) == CASE d = "d0" -> "K0" [] d \in {"d1", "n1"} -> "K1" [] OTHER -> "K2"
Initial == {"d1", "d2"} \cup (IF Old THEN {"d0"} ELSE {})
Writes == 2
Cap == 2

VARIABLES at, D, alive, hung, rq, waited, ans, marked, gate, ev
vars == <<at, D, alive, hung, rq, waited, ans, marked, gate, ev>>

Desc0 == [st |-> "closed", own |-> None, n |-> 0, stale |-> FALSE]
Open0(o) == [st |-> "open", own |-> o, n |-> 0, stale |-> FALSE]

Init ==
  /\ at = "O"
  /\ D = [d \in Descs |-> IF d \in Initial THEN Open0("O") ELSE Desc0]
  /\ alive = Kernels
  /\ hung = FALSE
  /\ rq = [st |-> "idle", waits |-> {}]
  /\ waited = 0
  /\ ans = [k \in Speakers |-> "none"]
  /\ marked = [k \in Speakers |-> FALSE]
  /\ gate = [k \in Speakers |-> FALSE]
  /\ ev = {}

Live(d) == Kernel(d) \in alive
IsOpen(d) == D[d].st \in {"open", "writing"}

Look ==
  /\ rq.st = "idle"
  /\ IF FixOlder /\ (alive \ Speakers) # {}
     THEN rq' = [rq EXCEPT !.st = "refused"]
     ELSE rq' = [st |-> "asking", waits |-> alive \cap Speakers]
  /\ UNCHANGED <<waited, at, D, alive, hung, ans, marked, gate, ev>>

DropDead ==
  /\ rq.st = "asking"
  /\ \E k \in rq.waits : k \notin alive /\ rq' = [rq EXCEPT !.waits = @ \ {k}]
  /\ UNCHANGED <<waited, at, D, alive, hung, ans, marked, gate, ev>>

Tick ==
  /\ rq.st = "asking"
  /\ \E k \in rq.waits : ans[k] = "none"
  /\ waited < (IF FixTimeout THEN Cap ELSE Cap + 1)
  /\ waited' = waited + 1
  /\ UNCHANGED <<at, D, alive, hung, rq, ans, marked, gate, ev>>

Timeout ==
  /\ FixTimeout
  /\ rq.st = "asking" /\ waited = Cap
  /\ \E k \in rq.waits : ans[k] = "none"
  /\ rq' = [rq EXCEPT !.st = "timedout"]
  /\ UNCHANGED <<waited, at, D, alive, hung, ans, marked, gate, ev>>

Heard(k) == k \notin rq.waits \/ ans[k] = "ok"

Write ==
  /\ rq.st = "asking"
  /\ \A k \in rq.waits : Heard(k)
  /\ at' = "N"
  /\ rq' = [rq EXCEPT !.st = "written"]
  /\ UNCHANGED <<waited, D, alive, hung, ans, marked, gate, ev>>

Done ==
  /\ rq.st \in {"written", "timedout"}
  /\ rq' = [rq EXCEPT !.st = "done"]
  /\ gate' = [k \in Speakers |-> FALSE]
  /\ UNCHANGED <<waited, at, D, alive, hung, ans, marked, ev>>

Writing(k) == \E d \in Descs : Kernel(d) = k /\ D[d].st = "writing"

Mark(k) ==
  /\ k \in alive /\ ~(hung /\ k = "K2")
  /\ rq.st = "asking" /\ k \in rq.waits /\ ~marked[k]
  /\ (FixDrain => ~Writing(k))
  /\ marked' = [marked EXCEPT ![k] = TRUE]
  /\ gate' = [gate EXCEPT ![k] = FixGate]
  /\ D' = [d \in Descs |-> IF FixMark /\ Kernel(d) = k /\ IsOpen(d) /\ D[d].own = at
                           THEN [D[d] EXCEPT !.stale = TRUE] ELSE D[d]]
  /\ UNCHANGED <<waited, at, alive, hung, rq, ans, ev>>

Answer(k) ==
  /\ k \in alive /\ ~(hung /\ k = "K2") /\ marked[k] /\ ans[k] = "none" /\ rq.st = "asking"
  /\ ans' = [ans EXCEPT ![k] = "ok"]
  /\ UNCHANGED <<waited, at, D, alive, hung, rq, marked, gate, ev>>

Lease(k) ==
  /\ ~FixLease
  /\ gate[k] /\ ans[k] = "ok"
  /\ gate' = [gate EXCEPT ![k] = FALSE]
  /\ UNCHANGED <<waited, at, D, alive, hung, rq, ans, marked, ev>>

Reopen(d) ==
  /\ d = "n1" /\ Live(d) /\ D[d].st = "closed"
  /\ ~gate[Kernel(d)]
  /\ D' = [D EXCEPT ![d] = Open0(at)]
  /\ UNCHANGED <<waited, at, alive, hung, rq, ans, marked, gate, ev>>

WriteStart(d) ==
  /\ Live(d) /\ D[d].st = "open" /\ D[d].n < Writes
  /\ IF D[d].stale
     THEN /\ ev' = ev \cup {<<d, "stale", None>>}
          /\ D' = [D EXCEPT ![d].n = @ + 1]
     ELSE /\ D' = [D EXCEPT ![d].st = "writing"]
          /\ UNCHANGED ev
  /\ UNCHANGED <<waited, at, alive, hung, rq, ans, marked, gate>>

WriteCommit(d) ==
  /\ Live(d) /\ D[d].st = "writing"
  /\ ev' = ev \cup {<<d, "w", at>>}
  /\ D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1]
  /\ UNCHANGED <<waited, at, alive, hung, rq, ans, marked, gate>>

Close(d) ==
  /\ Live(d) /\ D[d].st = "open"
  /\ D' = [D EXCEPT ![d].st = "done"]
  /\ UNCHANGED <<waited, at, alive, hung, rq, ans, marked, gate, ev>>

Die ==
  /\ Dies /\ "K2" \in alive
  /\ alive' = alive \ {"K2"}
  /\ gate' = [gate EXCEPT !["K2"] = FALSE]
  /\ UNCHANGED <<waited, at, D, hung, rq, ans, marked, ev>>

Hang ==
  /\ Hangs /\ ~hung /\ "K2" \in alive
  /\ hung' = TRUE
  /\ UNCHANGED <<waited, at, D, alive, rq, ans, marked, gate, ev>>

Settled ==
  /\ rq.st \in {"refused", "done"}
  /\ \A d \in Descs : D[d].st # "writing" \/ ~Live(d)

Idle == Settled /\ UNCHANGED vars

Next ==
  \/ Look \/ DropDead \/ Tick \/ Timeout \/ Write \/ Done \/ Die \/ Hang
  \/ \E k \in Speakers : Mark(k) \/ Answer(k) \/ Lease(k)
  \/ \E d \in Descs : Reopen(d) \/ WriteStart(d) \/ WriteCommit(d) \/ Close(d)
  \/ Idle

Spec == Init /\ [][Next]_vars

NoForeignWrite == \A e \in ev : e[1] # "d0" /\ e[2] = "w" => e[3] = D[e[1]].own
NoForeignWriteAll == \A e \in ev : e[2] = "w" => e[3] = D[e[1]].own
WaitCapped == waited <= Cap

NoStaleWhileUnasked == \A e \in ev : e[2] = "stale" => marked[Kernel(e[1])]

NotReachWritten == rq.st # "written"
NotReachRefused == rq.st # "refused"
NotReachTimedOut == rq.st # "timedout"
NotReachStale == ~\E e \in ev : e[2] = "stale"
NotReachNewWrite == ~\E e \in ev : e[2] = "w" /\ e[3] = "N"
====
