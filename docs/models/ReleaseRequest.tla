---- MODULE ReleaseRequest ----
(* A page or service worker that isn't a kernel (bios's installer, its integrity restore, its log
   rotation) replaces or removes a file in the kernel's OPFS tree and first asks every kernel tab
   on that root to let go of it (requestRelease, #2676). Chrome OPFS: a kernel descriptor names its
   file by path and writes through a handle it opens for each write.

   Tabs: K1 and K2 run kernels that speak the release protocol (they hold its marker lock); with
   Old, K0 runs an older kernel that doesn't. Each kernel tab has one descriptor (d1, d2, d0) open
   on P, which writes twice and may close, and K1 may open P again later (n1), which truncates P
   as it opens. With Dies, K2's tab may close at any point, losing its descriptor; with Hangs, K2
   may stop answering while its tab stays alive; with Refuses, K2 answers the ask with a refusal.
   With Leaves, the requester's page may close at any point; with Stalls, it may stop while it
   keeps its lock. With Boots, K3 is a kernel tab that starts while the request runs, and opens
   P later (n3). Others is how many of K1, K2 run: with 0, K3 is the only kernel on the root
   (bios's first boot: no tab to ask); Old and K2's faults need 2.

   The requester (requestRelease):
     Take      takes its asker lock, whose name carries P.
     Look      queries the Web Locks: the kernel tabs alive and which of them hold the marker.
               FixOlder: a live tab without the marker refuses at once (NoModificationAllowedError).
     Ask       posts the ask and collects the answers; a tab whose alive lock is gone needs none
               (DropDead).
     Commit    once every live tab answered ok, posts commit and collects the answers to it
               (FixCommitAck; without it, it writes at once).
     Fail      a refusal, a commit a tab answers expired, or the deadline: posts abort and lets go.
               Tick counts the wait over both phases; FixTimeout: at Cap ticks (timeoutMs) it
               gives up (TimeoutError). WaitCapped: no wait outlasts the cap.
     Write     once every live tab committed: removes P and writes N there (write()).
     Finish    posts done and lets go of its lock.
   A kernel tab that hears the ask (RemoteWatch.releaseAsked, Launcher.releasing):
     Block     holds the descriptors' I/O on P (FixBlock) and new opens of P (FixGate).
     Answer    FixDrain: once its writes in flight on P landed; posts ok. Nothing is marked yet.
     Lease     before it commits, its block ends by itself after the lease (RELEASE_LEASE_MS), and
               the ask, if not answered yet, or a commit after that is answered expired. FixLease: a committed block never ends by
               a timer.
     Commit    on commit, answers committed; the block stays.
     End       on done, marks its descriptors on P replaced: from then on they answer ESTALE and
               never open P again (FixCommitMark; without it, it marks when it answers); then the
               block ends. On abort, the block ends and nothing changes.
     Gone      when its requester's lock is released with neither (its page closed): after commit
               as done, before as abort. FixSettle: it first waits for a done or abort the
               requester posted before it let go.
     Busy      a caller that waited on a committed block for the lease (w reaches Cap) answers
               EBUSY and the block stays (FixBusy). BusyCapped: no caller waits longer.
   A kernel tab that starts (RemoteWatch.join, Launcher.joinedRelease):
     BootLock  takes its tab lock; Look sees it from then on.
     Scan      queries the held locks (FixJoinOrder: only after BootLock) and, for an asker lock
               it was not asked for yet, holds the lock's path until that lock is released
               (FixJoin), with no timer and EBUSY for a caller that waits on it for the lease.
               FixJoinFirst: the kernel serves no open before the scan. Nothing is marked: it had
               no descriptor open on the path.

   NoForeignWrite: a descriptor of a kernel that speaks the protocol writes only the file it
   opened. NoForeignWriteAll adds the older kernel's. NoStaleWithoutReplace: a descriptor answers
   ESTALE only once P was replaced, or its requester went away after commit. A state with nothing
   left to do may stutter (Idle); any other state with no step is a deadlock, checked.

   Bounds: one path, one request, two writes per descriptor, one later open.

   Code (compared with this model; `npm run models -- --stamp ReleaseRequest` after comparing
   again):
     src/release.ts requestRelease 0036a8b3
     src/release.ts kernelTabs 0e738714
     src/release.ts answered 503c7bf6
     src/fs/remote.ts RemoteWatch.releaseAsked 245a58a3
     src/fs/remote.ts RemoteWatch.releaseHeard 369b8021
     src/fs/remote.ts RemoteWatch.releaseEnded 6e5b2103
     src/launcher.ts Launcher.releasing 08b0fc21
     src/fs/release-gate.ts ReleaseGate.pass 631829e6
     src/fs/release-gate.ts ReleaseGates.hold 3c3fa3f9
     src/fs/release-gate.ts ReleaseGates.released 0c8005b4
     src/fs/remote.ts RemoteWatch.joinAskers 3aa8baa7
     src/fs/remote.ts RemoteWatch.joinReleases 44406988
     src/launcher.ts Launcher.joinedRelease 3b7bed5a
     src/launcher.ts Launcher.peerOptions fc96ddbf
     src/mount/mount-fs.ts HeldPaths.replace 5159dbbd
     src/kernel/vfs-file.ts VfsNodes.revoke f40b4f08
     src/kernel/vfs-file.ts description 72db27a4
     src/kernel/process.ts WasmProcess.openNamed c849329e
     src/kernel/process.ts WasmProcess.openChecked 2ae17a2d
     src/kernel/process.ts WasmProcess.openPlain 92d94bc2
     src/kernel/process.ts WasmProcess.openAt 0c0589eb
     src/kernel/process.ts WasmProcess.openOrCreate 25fc1772
     src/realm/sync-fs-dispatch.ts keptOr 0a1ce7a5
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Old, Dies, Hangs, Refuses, Leaves, Stalls, Boots, Others,
          FixJoin, FixJoinFirst, FixJoinOrder, FixOlder, FixTimeout, FixDrain, FixBlock, FixGate, FixCommitMark, FixCommitAck,
          FixLease, FixSettle, FixBusy

None == "none"
Booting == IF Boots THEN {"K3"} ELSE {}
Running == CASE Others = 0 -> {} [] Others = 1 -> {"K1"} [] OTHER -> {"K1", "K2"} \cup
                                                                (IF Old THEN {"K0"} ELSE {})
Kernels == Running \cup Booting
Speakers == (Kernels \ {"K0"})
Descs == {"d0", "d1", "d2", "n1", "n3"}
Kernel(d) ==
  CASE d = "d0" -> "K0" [] d \in {"d1", "n1"} -> "K1" [] d = "n3" -> "K3" [] OTHER -> "K2"
Initial == {"d1", "d2"} \cup (IF Old THEN {"d0"} ELSE {})
Later == {"n1", "n3"}
Writes == 2
Cap == 2

VARIABLES at, D, w, alive, hung, rq, waited, ans, cans, tab, gate, boot, ev
vars == <<at, D, w, alive, hung, rq, waited, ans, cans, tab, gate, boot, ev>>

Desc0 == [st |-> "closed", own |-> None, n |-> 0, stale |-> FALSE]
Open0(o) == [st |-> "open", own |-> o, n |-> 0, stale |-> FALSE]
Rq0 == [st |-> "idle", asked |-> {}, waits |-> {}, commit |-> FALSE, abort |-> FALSE,
        done |-> FALSE, why |-> None]

Init ==
  /\ at = "O"
  /\ D = [d \in Descs |-> IF d \in Initial THEN Open0("O") ELSE Desc0]
  /\ w = [d \in Descs |-> 0]
  /\ alive = Kernels
  /\ hung = FALSE
  /\ rq = Rq0
  /\ waited = 0
  /\ ans = [k \in Speakers |-> None]
  /\ cans = [k \in Speakers |-> None]
  /\ tab = [k \in Speakers |-> "idle"]
  /\ gate = [k \in Speakers |-> FALSE]
  /\ boot = [lock |-> FALSE, scanned |-> FALSE, joined |-> FALSE]
  /\ ev = {}

Live(d) == Kernel(d) \in alive
Tabs == alive \ (IF boot.lock THEN {} ELSE {"K3"})
AskerHeld == rq.st \in {"locked", "asking", "committing", "written", "stalled"}
IsOpen(d) == D[d].st \in {"open", "writing"}
Acts(k) == k \in alive /\ ~(hung /\ k = "K2")
Active == rq.st \in {"asking", "committing"}
Pending(k) == IF rq.st = "asking" THEN ans[k] = None ELSE FixCommitAck /\ cans[k] = None

Take ==
  /\ rq.st = "idle"
  /\ rq' = [rq EXCEPT !.st = "locked"]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Look ==
  /\ rq.st = "locked"
  /\ IF FixOlder /\ (Tabs \ Speakers) # {}
     THEN rq' = [rq EXCEPT !.st = "refused", !.why = "older"]
     ELSE rq' = [rq EXCEPT !.st = "asking", !.asked = Tabs \cap Speakers,
                           !.waits = Tabs \cap Speakers]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

DropDead ==
  /\ Active
  /\ \E k \in rq.waits : k \notin Tabs /\ rq' = [rq EXCEPT !.waits = @ \ {k}]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Tick ==
  /\ Active
  /\ \E k \in rq.waits : Pending(k)
  /\ waited < (IF FixTimeout THEN Cap ELSE Cap + 1)
  /\ waited' = waited + 1
  /\ UNCHANGED <<boot, at, D, w, alive, hung, rq, ans, cans, tab, gate, ev>>

Fail(why) ==
  /\ rq' = [rq EXCEPT !.st = "done", !.abort = TRUE, !.why = why]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Timeout ==
  /\ FixTimeout /\ Active /\ waited = Cap
  /\ \E k \in rq.waits : Pending(k)
  /\ Fail("timeout")

Refused ==
  /\ rq.st = "asking"
  /\ \E k \in rq.waits : ans[k] = "refused"
  /\ Fail("refused")

Expired ==
  /\ Active
  /\ \E k \in rq.waits : ans[k] = "expired" \/ cans[k] = "expired"
  /\ Fail("expired")

Commit ==
  /\ rq.st = "asking"
  /\ \A k \in rq.waits : ans[k] = "ok"
  /\ rq' = [rq EXCEPT !.st = "committing", !.commit = TRUE]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Write ==
  /\ rq.st = "committing"
  /\ FixCommitAck => \A k \in rq.waits : cans[k] = "ok"
  /\ at' = "N"
  /\ rq' = [rq EXCEPT !.st = "written"]
  /\ UNCHANGED <<boot, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Finish ==
  /\ rq.st = "written"
  /\ rq' = [rq EXCEPT !.st = "done", !.done = TRUE]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Leave ==
  /\ Leaves /\ rq.st \in {"locked", "asking", "committing", "written"}
  /\ rq' = [rq EXCEPT !.st = "gone"]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Stall ==
  /\ Stalls /\ rq.st \in {"locked", "asking", "committing", "written"}
  /\ rq' = [rq EXCEPT !.st = "stalled"]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, waited, ans, cans, tab, gate, ev>>

Marked(k) == [d \in Descs |-> IF Kernel(d) = k /\ IsOpen(d) THEN [D[d] EXCEPT !.stale = TRUE]
                              ELSE D[d]]

Writing(k) == \E d \in Descs : Kernel(d) = k /\ D[d].st = "writing"

Block(k) ==
  /\ Acts(k) /\ k \in rq.asked /\ tab[k] = "idle" /\ ~(Refuses /\ k = "K2")
  /\ tab' = [tab EXCEPT ![k] = "blocking"]
  /\ gate' = [gate EXCEPT ![k] = TRUE]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, rq, waited, ans, cans, ev>>

Refuse(k) ==
  /\ Refuses /\ k = "K2" /\ Acts(k) /\ k \in rq.asked /\ tab[k] = "idle"
  /\ ans' = [ans EXCEPT ![k] = "refused"]
  /\ tab' = [tab EXCEPT ![k] = "ended"]
  /\ UNCHANGED <<boot, at, D, w, alive, hung, rq, waited, cans, gate, ev>>

Answer(k) ==
  /\ Acts(k) /\ tab[k] = "blocking"
  /\ FixDrain => ~Writing(k)
  /\ ans' = [ans EXCEPT ![k] = "ok"]
  /\ tab' = [tab EXCEPT ![k] = "acked"]
  /\ D' = IF FixCommitMark THEN D ELSE Marked(k)
  /\ UNCHANGED <<boot, at, w, alive, hung, rq, waited, cans, gate, ev>>

Lease(k) ==
  /\ ~(k = "K3" /\ boot.joined)
  /\ Acts(k)
  /\ tab[k] \in {"blocking", "acked"} \/ (~FixLease /\ tab[k] = "committed")
  /\ tab' = [tab EXCEPT ![k] = "expired"]
  /\ gate' = [gate EXCEPT ![k] = FALSE]
  /\ ans' = IF tab[k] = "blocking" THEN [ans EXCEPT ![k] = "expired"] ELSE ans
  /\ UNCHANGED <<boot, at, D, w, alive, hung, rq, waited, cans, ev>>

Committed(k) ==
  /\ Acts(k) /\ rq.commit /\ cans[k] = None /\ tab[k] \in {"acked", "expired"}
  /\ IF tab[k] = "acked"
     THEN /\ cans' = [cans EXCEPT ![k] = "ok"]
          /\ tab' = [tab EXCEPT ![k] = "committed"]
     ELSE /\ cans' = [cans EXCEPT ![k] = "expired"]
          /\ UNCHANGED tab
  /\ UNCHANGED <<boot, at, D, w, alive, hung, rq, waited, ans, gate, ev>>

Ended(k, replaced) ==
  /\ tab' = [tab EXCEPT ![k] = "ended"]
  /\ gate' = [gate EXCEPT ![k] = FALSE]
  /\ D' = IF replaced /\ FixCommitMark THEN Marked(k) ELSE D
  /\ UNCHANGED <<boot, at, w, alive, hung, rq, waited, ans, cans, ev>>

Aborted(k) ==
  /\ Acts(k) /\ rq.abort /\ tab[k] \in {"blocking", "acked", "committed"}
  /\ Ended(k, FALSE)

Done(k) ==
  /\ Acts(k) /\ rq.done /\ tab[k] = "committed"
  /\ Ended(k, TRUE)

Gone(k) ==
  /\ Acts(k) /\ rq.st \in {"gone", "done"} /\ tab[k] \in {"blocking", "acked", "committed"}
  /\ FixSettle => ~rq.abort /\ ~rq.done
  /\ Ended(k, tab[k] = "committed")

Joined(d) == Kernel(d) = "K3" /\ boot.joined
Blocked(d) == Kernel(d) \in Speakers /\ (gate[Kernel(d)] \/ Joined(d))
Waiting(d) ==
  /\ Live(d) /\ Blocked(d) /\ (Joined(d) \/ tab[Kernel(d)] = "committed")
  /\ \/ FixBlock /\ D[d].st = "open" /\ D[d].n < Writes
     \/ FixGate /\ d \in Later /\ D[d].st = "closed"

BootLock ==
  /\ Boots /\ ~boot.lock
  /\ boot' = [boot EXCEPT !.lock = TRUE]
  /\ UNCHANGED <<at, D, w, alive, hung, rq, waited, ans, cans, tab, gate, ev>>

Scan ==
  /\ Boots /\ ~boot.scanned
  /\ FixJoinOrder => boot.lock
  /\ boot' = [boot EXCEPT !.scanned = TRUE,
                           !.joined = FixJoin /\ AskerHeld /\ tab["K3"] = "idle"]
  /\ UNCHANGED <<at, D, w, alive, hung, rq, waited, ans, cans, tab, gate, ev>>

JoinEnd ==
  /\ boot.joined /\ ~AskerHeld
  /\ boot' = [boot EXCEPT !.joined = FALSE]
  /\ UNCHANGED <<at, D, w, alive, hung, rq, waited, ans, cans, tab, gate, ev>>

Reopen(d) ==
  /\ d \in Later /\ Live(d) /\ D[d].st = "closed"
  /\ d = "n3" => (FixJoinFirst => boot.scanned)
  /\ FixGate => ~Blocked(d)
  /\ D' = [D EXCEPT ![d] = [Open0(at) EXCEPT !.st = "writing"]]
  /\ w' = [w EXCEPT ![d] = 0]
  /\ UNCHANGED <<boot, at, alive, hung, rq, waited, ans, cans, tab, gate, ev>>

WriteStart(d) ==
  /\ Live(d) /\ D[d].st = "open" /\ D[d].n < Writes
  /\ FixBlock => ~Blocked(d)
  /\ IF D[d].stale
     THEN /\ ev' = ev \cup {<<d, "stale", None>>}
          /\ D' = [D EXCEPT ![d].n = @ + 1]
     ELSE /\ D' = [D EXCEPT ![d].st = "writing"]
          /\ UNCHANGED ev
  /\ w' = [w EXCEPT ![d] = 0]
  /\ UNCHANGED <<boot, at, alive, hung, rq, waited, ans, cans, tab, gate>>

WriteCommit(d) ==
  /\ Live(d) /\ D[d].st = "writing"
  /\ ev' = ev \cup {<<d, "w", at>>}
  /\ D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1]
  /\ UNCHANGED <<boot, at, w, alive, hung, rq, waited, ans, cans, tab, gate>>

Close(d) ==
  /\ Live(d) /\ D[d].st = "open"
  /\ D' = [D EXCEPT ![d].st = "done"]
  /\ w' = [w EXCEPT ![d] = 0]
  /\ UNCHANGED <<boot, at, alive, hung, rq, waited, ans, cans, tab, gate, ev>>

Wait(d) ==
  /\ Waiting(d)
  /\ w[d] < (IF FixBusy THEN Cap ELSE Cap + 1)
  /\ w' = [w EXCEPT ![d] = @ + 1]
  /\ UNCHANGED <<boot, at, D, alive, hung, rq, waited, ans, cans, tab, gate, ev>>

Busy(d) ==
  /\ FixBusy /\ Waiting(d) /\ w[d] = Cap
  /\ ev' = ev \cup {<<d, "busy", None>>}
  /\ D' = IF D[d].st = "open" THEN [D EXCEPT ![d].n = @ + 1] ELSE [D EXCEPT ![d].st = "busy"]
  /\ w' = [w EXCEPT ![d] = 0]
  /\ UNCHANGED <<boot, at, alive, hung, rq, waited, ans, cans, tab, gate>>

Die ==
  /\ Dies /\ "K2" \in alive
  /\ alive' = alive \ {"K2"}
  /\ gate' = [gate EXCEPT !["K2"] = FALSE]
  /\ UNCHANGED <<boot, at, D, w, hung, rq, waited, ans, cans, tab, ev>>

Hang ==
  /\ Hangs /\ ~hung /\ "K2" \in alive
  /\ hung' = TRUE
  /\ UNCHANGED <<boot, at, D, w, alive, rq, waited, ans, cans, tab, gate, ev>>

Settled ==
  /\ rq.st \in {"refused", "done", "gone", "stalled"}
  /\ \A d \in Descs : D[d].st # "writing" \/ ~Live(d)

Idle == Settled /\ UNCHANGED vars

Next ==
  \/ Take \/ Look \/ DropDead \/ Tick \/ Timeout \/ Refused \/ Expired \/ Commit \/ Write
  \/ Finish \/ BootLock \/ Scan \/ JoinEnd
  \/ Leave \/ Stall \/ Die \/ Hang
  \/ \E k \in Speakers :
       Block(k) \/ Refuse(k) \/ Answer(k) \/ Lease(k) \/ Committed(k) \/ Aborted(k) \/ Done(k)
       \/ Gone(k)
  \/ \E d \in Descs : Reopen(d) \/ WriteStart(d) \/ WriteCommit(d) \/ Close(d) \/ Wait(d)
                      \/ Busy(d)
  \/ Idle

Spec == Init /\ [][Next]_vars

NoForeignWrite == \A e \in ev : e[1] # "d0" /\ e[2] = "w" => e[3] = D[e[1]].own
NoForeignWriteAll == \A e \in ev : e[2] = "w" => e[3] = D[e[1]].own
NoStaleWithoutReplace ==
  \A e \in ev : e[2] = "stale" => at = "N" \/ (rq.st = "gone" /\ rq.commit)
WaitCapped == waited <= Cap
BusyCapped == \A d \in Descs : w[d] <= Cap

NotReachWritten == rq.st # "written"
NotReachRefused == rq.why # "older"
NotReachTimedOut == rq.why # "timeout"
NotReachStale == ~\E e \in ev : e[2] = "stale"
NotReachNewWrite == ~\E e \in ev : e[2] = "w" /\ e[3] = "N"
NotReachExpired == rq.why # "expired"
NotReachBusy == ~\E e \in ev : e[2] = "busy"
NotReachAbortAfterAnswer == ~(rq.why = "refused" /\ ans["K1"] = "ok" /\ tab["K1"] = "ended")
NotReachGoneBeforeCommit == ~(rq.st = "gone" /\ ~rq.commit /\ ans["K1"] = "ok")
NotReachJoined == ~boot.joined
NotReachJoinedBusy == ~(<<"n3", "busy", None>> \in ev /\ boot.joined)
NotReachJoinedNew == ~(\E e \in ev : e[1] = "n3" /\ e[2] = "w" /\ e[3] = "N" /\ boot.scanned
                       /\ rq.commit /\ "K3" \notin rq.asked)
NotReachJoinedAsked == ~(boot.joined /\ tab["K3"] # "idle")
NotReachAskedFirst == ~(boot.scanned /\ ~boot.joined /\ AskerHeld /\ tab["K3"] # "idle")
NotReachGoneAfterCommit == ~(rq.st = "gone" /\ cans["K1"] = "ok" /\ tab["K1"] = "ended")
====
