---- MODULE LockService ----
(* The flock(2) service a kernel shares with the other kernels on its root: LockService in
   src/kernel/lock-service.ts, over FlockTable in src/kernel/locks.ts. One kernel leads (it holds
   the Web Lock slicc-locks-leader); the others ask it over a BroadcastChannel and keep a mirror of
   their own locks, which they hand to the next leader when the leader's tab goes away.

   Each kernel runs one process, which flocks one file, so a kernel's id is also its owner's.
   The channel is modelled as one log in total order, every kernel reading it at its own pace
   and never its own posts (the most favourable reading of BroadcastChannel: the bugs below need
   no reordering). Steps:
     StartSet / StartWait   flock(LOCK_NB) / flock() on a process (flockSet / flockWait): on the
                            leader one FlockTable step, on a follower an `fset` ask
     Reply                  answered() on the follower, and the rest of flockSet / flockWait
     Signal                 a signal for a process blocked in flock(): ask()'s abort listener
                            on a follower, the FlockTable.wait signal on the leader
     Receive                receive(): adopt, cancel, an ask (request(), which waits for settled)
     ServeOwn / ServeDeferred / Wake / LocalWake / LateFail
                            lead()'s own pending asks, then the requests that waited for
                            settled, then a FlockTable.wait (of a remote ask or of the leader's
                            own process) woken by a drop: in the microtasks after the drop, so
                            before the leader reads another message or starts another call. A
                            woken wait whose signal was aborted after the wake takes the lock
                            if it is free, and otherwise ends EINTR (LateFail)
     Crash / Lead / Settle  the leader's tab closes; the next kernel in the Web Lock's queue runs
                            lead() (reassert), and ANNOUNCE_WAIT_MS later its settled resolves,
                            by when (the timing assumed) every follower's adopt has arrived
     Register               the lock manager registers a kernel's alive Web Lock
                            (slicc-locks-alive), requested in the constructor; with LateReg, any
                            time after the kernel starts and posts (#2458)
     PruneQuery / PruneRun  the leader's prune() (every PRUNE_MS while it tracks a remote kernel,
                            and at once when it starts tracking one): locks.query(), then its loop
                            over the kernels it tracks then (ownerOf and tokens, made when the
                            leader serves a kernel's ask or reads its adopt)
     FollowerClose          a follower's tab closes: its alive lock passes on, its posts in flight
                            are still read

   Promises:
     Exclusion        no two processes believe they hold the file where one holds it exclusive
     Agree            once nothing is in flight, the leader's table is what every process was told
     Bounded          once nothing is in flight, the leader holds no aborted controller
     Interruptible    a process a signal reaches in flock() returns from it
     Freed            the flocks and FlockTable.waits of a kernel whose tab closed go at the
                      leader that tracks them (under Observed)
     AbortedClosed    prune() aborts the waits only of kernels whose tabs closed
     AbortStops       a FlockTable.wait prune() aborted never takes the lock

   The fixes, each a constant. LockService.cfg has them all: it is the code once the three
   fixes are in, one pull request each, which sets its own constant's meaning to what it
   implemented and stamps the functions it changed. LockServiceBroken<Fix>.cfg is the code without
   that fix, and must break:
     FixCancel        a cancelled ask stays pending and waits for the leader's answer, which is
                      EINTR or the grant the leader made first: ask()'s abort listener only
                      posts the cancel, reassert() posts it again after the ask, and lead()
                      answers a cancelled ask of its own with EINTR. The leader aborts the wait
                      of an ask it has not answered, also one it has not served yet (receive())
     FixLeadSignals   lead() serves its own pending asks, and ask() on a leader its ask, with the
                      process's abort signal: a signal ends the wait with EINTR, and one that
                      came before settled ends it when lead() serves the ask, unless the lock
                      is free by then
     FixStaleCancel   the leader keeps a cancel for an ask it has not served only while a
                      request() for that id waits for settled (`serving`), and drops the
                      controller when the last one is done: a cancel that crossed the old
                      leader's grant and reaches the next leader finds no request and is
                      ignored (#2398)
     FixMirror        a follower's mirror drops its lock when an fset of another kind fails, as
                      FlockTable.set on the leader did: flockSet's `else drop(owner)`, which
                      flockWait's first try goes through too
   The leader can serve one ask twice, as posted and as re-sent by reassert(), when the first copy
   reaches it after lead(): both copies wait for one lock for one owner, a drop wakes both before
   the leader reads anything else, and they answer alike, so request() needs no more than
   `granted` to tell them apart.
   One more, for the kernels' alive locks and prune():
     FixAbortWaits    prune() aborts the FlockTable.waits (and record waits) of a kernel whose
                      alive lock a query issued after an earlier one that listed it held no
                      longer lists (`seenAt`, by query order): it was released, so the kernel's
                      tab closed. On main a closed kernel's wait stayed after prune() dropped its
                      token, and when the lock came free it took the lock for nobody until the
                      leader's tab closed. A kernel no query has listed yet, one whose lock is
                      still being registered (#2458) or that closed before any query, keeps its
                      waits, as on main: a missing lock proves nothing about it. prune() also runs
                      at once when the leader starts tracking a kernel, to see it held soon
     FixAbortSeen     that condition: LockServiceBrokenAbortSeen.cfg aborts the waits of every
                      kernel missing from a query and breaks AbortedClosed with a kernel whose
                      lock is registered late
     FixAbortFirst    prune() aborts those waits (abortGone()) before its loop drops any lock.
                      On main the loop ran first: a holder and a waiter on one file, both seen,
                      whose tabs closed before one query, went in one prune(), the holder's drop
                      woke the waiter's FlockTable.wait, a wake takes the abort listener away,
                      so the abort after it did nothing, and the woken wait took the free file
                      under the token the same loop had forgotten: for nobody, until the
                      leader's tab closed (#2514). LockServiceBrokenAbortFirst.cfg is that order
                      and breaks AbortStops; LockServicePruneClose.cfg holds with two closes.
                      Record waits (LockTable.wait, `release`) take the same order in the code
   A gone kernel's seenAt entry stays (`departed`, the last DEPARTED_KEEP = 4096 of them, the
   oldest evicted first; SeenKeep in the model), so an ask it posted before its tab closed and
   that reaches the leader later is aborted too. LockServiceBrokenEvict.cfg, every fix on with
   SeenKeep = 0, is that late ask once the entry has been evicted: it takes the file for nobody,
   as on main. The configurations that hold keep every gone kernel (SeenKeep = 2).
   And assumptions, of which two have their Broken configuration:
     Timing           a kernel has read what was posted before the leader's tab closed by the
                      time the Web Lock passes to it
     Observed         a kernel the leader tracks is listed by one of its queries before its tab
                      closes; only LockServicePruneLive.cfg assumes it, and
                      LockServiceBrokenObserved.cfg is main's leak without it, which this fix
                      leaves to the kernels no query listed
   prune() on main still drops the locks of any kernel its query does not list, also one whose
   lock is still being registered (#2514); LockServicePrune.cfg checks Exclusion only with every
   alive lock registered from the start, and LockServicePruneLate.cfg checks AbortedClosed with
   late registration. Freed covers a closed kernel's flocks and FlockTable.waits at the leader,
   also those of asks that reach it after the kernel was seen gone, under Observed and while its
   departed entry is kept.

   Bounds: three kernels (two of them are needed for every bug, three for the hand-over ones), one
   crash, MaxOps flock() calls in all: 3 for LockService.cfg (seconds, as npm test runs it), and for
   each Broken one the fewest that break it (2, or 3 for Mirror and StaleCancel), so every configuration stays
   under 2 GB on a CI runner. LockService.cfg declares SYMMETRY Followers: the kernels other than
   First are interchangeable (nothing in the model orders them), which halves the states it
   stores, and is sound for its invariants; of the Broken and liveness configurations only
   BrokenStaleCancel uses it, to stay under 2 GB.
   MaxOps = 4 holds too (259 M states without the symmetry, 6 to 10 min on 8 cores): run that by hand
   after changing the model. LockService.cfg checks the invariants; LockServiceLive.cfg checks
   Interruptible, a liveness property, with the fixes in the code and MaxOps = 2 (seconds; it
   holds at 3 too, in 4 min).
   The alive-lock configurations: LockServicePrune.cfg (three kernels, a crash, MaxOps = 2, 1.5 M
   states, 25 s on one core), LockServicePruneClose.cfg (three kernels, two closes, no crash,
   MaxOps = 2), LockServicePruneLate.cfg and LockServicePruneLive.cfg (two kernels, MaxOps = 3),
   each Broken one with two kernels, and BrokenAbortFirst with the three a holder and a waiter
   that both close need. The other configurations have
   LateReg = FALSE, MaxCloses = 0 and Pruning = FALSE, and check what they checked before.

   Code (compared with this model; `npm run models -- --stamp LockService` after comparing again):
     src/kernel/lock-service.ts LockService.watchRemotes 86ed32ed
     src/kernel/lock-service.ts LockService.prune 1e52160f
     src/kernel/lock-service.ts LockService.saw f8318d7c
     src/kernel/lock-service.ts LockService.abortGone 50b593e8
     src/kernel/lock-service.ts LockService.lead d2677da6
     src/kernel/lock-service.ts LockService.receive d5098d58
     src/kernel/lock-service.ts LockService.answered 0ad7e356
     src/kernel/lock-service.ts LockService.request 088729cf
     src/kernel/lock-service.ts LockService.done 7d207299
     src/kernel/lock-service.ts LockService.serve 27e5b3fc
     src/kernel/lock-service.ts LockService.reassert 74203025
     src/kernel/lock-service.ts LockService.adopt 9f899399
     src/kernel/lock-service.ts LockService.ask 4630f20b
     src/kernel/lock-service.ts LockService.flockSet 7716281b
     src/kernel/lock-service.ts LockService.flockWait 1bfac4db
     src/kernel/locks.ts FlockTable.set 89a32ff0
     src/kernel/locks.ts FlockTable.wait 2bef025f
     src/kernel/locks.ts FlockTable.drop 00807406
*)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Kernels, First, MaxOps,  \* flock() calls in all
          MaxCrashes, FixCancel, FixLeadSignals, FixMirror, FixStaleCancel, Timing,
          LateReg, MaxCloses, Pruning, FixAbortWaits, FixAbortSeen, FixAbortFirst, SeenKeep,
          Observed

NoK == "nokernel"
NoId == <<NoK, 0>>
Kinds == {"none", "shared", "exclusive"}
Wants == {"shared", "exclusive", "unlock"}
NoAsk == [id |-> NoId, op |-> "none", kind |-> "none"]

VARIABLES
  alive,      \* the kernel's tab is open
  leader,     \* the kernel whose `leader` is true, or NoK between a crash and the next lead()
  settled,    \* the leader's `settled` has resolved
  table,      \* table[k][o]: kernel k's FlockTable entry for owner o (a follower: only its own)
  belief,     \* what flock() last told process k it holds
  pc,         \* process k: idle, set, wset, wwait, wcancel (FixCancel), lwait
  want,       \* the kind process k asked for
  sig,        \* a signal reached process k in flock() and did not end it
  abortable,  \* process k's wait on the leader's FlockTable listens to its signal
  pending,    \* kernel k's pending ask (one process, so at most one), NoAsk when none
  nid,        \* kernel k's `next`
  msgs,       \* the channel's log
  cursor,     \* how much of it kernel k has read
  waits,      \* the leader's FlockTable.wait calls for remote asks, blocked
  deferred,   \* the leader's requests waiting for settled, in order
  granted,    \* the leader's `granted`: <<id, result>>
  cancelled,  \* the leader's aborted controllers for asks not yet served (FixCancel)
  own,        \* the pending ask lead() took from its own map, served once settled
  ops,        \* flock() calls made by process k
  crashes,
  reassertAt, \* where the current leader's reassert is in the log
  crashAt,    \* how long the log was when the leader crashed
  pr          \* alive locks and the leader's prune(): reg (registered with the lock manager),
              \* seen (a query listed it held), on/snap (a query answered), stale and leaked
              \* (FlockTable.wait of a pruned kernel), late (a wait a drop woke before prune()
              \* aborted it), took (such a wait took the lock), aborted, closes, cut

vars == <<alive, leader, settled, table, belief, pc, want, sig, abortable, pending, nid, msgs,
          cursor, waits, deferred, granted, cancelled, own, ops, crashes, reassertAt, crashAt, pr>>

Calls == LET Sum[S \in SUBSET Kernels] ==
                IF S = {} THEN 0 ELSE LET x == CHOOSE y \in S : TRUE IN ops[x] + Sum[S \ {x}]
         IN Sum[Kernels]

Norm(w) == IF w = "unlock" THEN "none" ELSE w

\* FlockTable.free
Free(t, o, k) == \A x \in Kernels : (x # o /\ t[x] # "none") => (k = "shared" /\ t[x] = "shared")

\* FlockTable.set: <<returned, the table after>>. A lock of another kind is dropped first.
FSet(t, o, w) ==
  IF t[o] = Norm(w) /\ w # "unlock" THEN <<TRUE, t>>
  ELSE LET t1 == [t EXCEPT ![o] = "none"] IN
       IF w = "unlock" THEN <<TRUE, t1>>
       ELSE IF ~Free(t1, o, w) THEN <<FALSE, t1>>
       ELSE <<TRUE, [t1 EXCEPT ![o] = w]>>

M(t, id, from, to, op, kind, res) ==
  [t |-> t, id |-> id, from |-> from, to |-> to, op |-> op, kind |-> kind, res |-> res]
Reply(id, from, to, res) == M("reply", id, from, to, "none", "none", res)
AskMsg(id, from, a) == M("ask", id, from, NoK, a.op, a.kind, "none")
Cancel(id, from) == M("cancel", id, from, NoK, "none", "none", "none")

Known(id) == \E g \in granted : g[1] = id
Deferred(id) == \E d \in 1..Len(deferred) : deferred[d].id = id
KnownRes(id) == (CHOOSE g \in granted : g[1] = id)[2]

\* A leader whose settled resolved runs lead()'s and request()'s continuations before any task.
Serving(k) == leader = k /\ settled /\ (own[k] # NoAsk \/ deferred # <<>>)
\* A drop wakes every FlockTable.wait on the file: one that can take the lock now runs next.
\* So does one whose signal was aborted after the drop woke it: it takes the lock or ends EINTR.
Woken(k) == leader = k /\ (\/ \E w \in waits : FSet(table[k], w.from, w.kind)[1] \/ w.id \in pr.late
                           \/ pc[k] = "lwait" /\ FSet(table[k], k, want[k])[1])
Draining(k) == Serving(k) \/ Woken(k)
Ready(k) == alive[k] /\ ~Draining(k)

Init ==
  /\ alive = [k \in Kernels |-> TRUE]
  /\ leader = First
  /\ settled = TRUE
  /\ table = [k \in Kernels |-> [o \in Kernels |-> "none"]]
  /\ belief = [k \in Kernels |-> "none"]
  /\ pc = [k \in Kernels |-> "idle"]
  /\ want = [k \in Kernels |-> "none"]
  /\ sig = [k \in Kernels |-> FALSE]
  /\ abortable = [k \in Kernels |-> TRUE]
  /\ pending = [k \in Kernels |-> NoAsk]
  /\ nid = [k \in Kernels |-> 0]
  /\ msgs = <<>>
  /\ cursor = [k \in Kernels |-> 0]
  /\ waits = {}
  /\ deferred = <<>>
  /\ granted = {}
  /\ cancelled = {}
  /\ own = [k \in Kernels |-> NoAsk]
  /\ ops = [k \in Kernels |-> 0]
  /\ crashes = 0
  /\ reassertAt = 0
  /\ crashAt = 0
  /\ pr = [reg |-> [k \in Kernels |-> ~LateReg \/ k = First], seen |-> {}, on |-> FALSE,
          snap |-> {}, stale |-> {}, leaked |-> {}, late |-> {}, took |-> FALSE, aborted |-> {},
          dep |-> <<>>, closes |-> 0, cut |-> [k \in Kernels |-> 0]]

\* Process k returns from flock() holding `kind`.
Done(k, kind) ==
  /\ belief' = [belief EXCEPT ![k] = kind]
  /\ pc' = [pc EXCEPT ![k] = "idle"]
  /\ sig' = [sig EXCEPT ![k] = FALSE]

\* A follower posts an ask: ask() puts it in pending and on the channel.
Post(k, op, kind, extra) ==
  LET a == [id |-> <<k, nid[k] + 1>>, op |-> op, kind |-> kind] IN
  /\ pending' = [pending EXCEPT ![k] = a]
  /\ nid' = [nid EXCEPT ![k] = @ + 1]
  /\ msgs' = msgs \o extra \o <<AskMsg(a.id, k, a)>>

\* flockSet, flock(LOCK_NB) and flock(LOCK_UN)
StartSet(k, w) ==
  /\ Ready(k) /\ pc[k] = "idle" /\ Calls < MaxOps /\ Norm(w) # belief[k]
  /\ ops' = [ops EXCEPT ![k] = @ + 1]
  /\ want' = [want EXCEPT ![k] = w]
  /\ IF leader = k
       THEN /\ settled
            /\ LET r == FSet(table[k], k, w) IN
                 /\ table' = [table EXCEPT ![k] = r[2]]
                 /\ Done(k, IF r[1] THEN Norm(w) ELSE "none")
            /\ UNCHANGED <<pr, pending, nid, msgs>>
       ELSE /\ Post(k, "fset", w, <<>>)
            /\ pc' = [pc EXCEPT ![k] = "set"]
            /\ UNCHANGED <<pr, table, belief, sig>>
  /\ UNCHANGED <<pr, alive, leader, settled, abortable, cursor, waits, deferred, granted, cancelled,
                 own, crashes, reassertAt, crashAt>>

\* flockWait, flock() that blocks
StartWait(k, w) ==
  /\ Ready(k) /\ pc[k] = "idle" /\ Calls < MaxOps /\ w # "unlock" /\ w # belief[k]
  /\ ops' = [ops EXCEPT ![k] = @ + 1]
  /\ want' = [want EXCEPT ![k] = w]
  /\ IF leader = k
       THEN /\ settled
            /\ LET r == FSet(table[k], k, w) IN
                 /\ table' = [table EXCEPT ![k] = r[2]]
                 /\ IF r[1] THEN Done(k, w)
                    ELSE /\ pc' = [pc EXCEPT ![k] = "lwait"]
                         /\ belief' = [belief EXCEPT ![k] = "none"]
                         /\ UNCHANGED sig
            /\ abortable' = [abortable EXCEPT ![k] = TRUE]
            /\ UNCHANGED <<pr, pending, nid, msgs>>
       ELSE /\ Post(k, "fset", w, <<>>)
            /\ pc' = [pc EXCEPT ![k] = "wset"]
            /\ UNCHANGED <<pr, table, belief, sig, abortable>>
  /\ UNCHANGED <<pr, alive, leader, settled, cursor, waits, deferred, granted, cancelled, own,
                 crashes, reassertAt, crashAt>>

\* A signal reaches a process blocked in flock().
Signal(k) ==
  /\ alive[k] /\ ~sig[k] /\ pc[k] \in {"wwait", "lwait"}
  /\ IF pc[k] = "lwait"
       THEN IF abortable[k]
              THEN /\ Done(k, "none") /\ UNCHANGED <<pr, pending, msgs, own>>
              ELSE /\ sig' = [sig EXCEPT ![k] = TRUE]
                   /\ UNCHANGED <<pr, pending, msgs, own, belief, pc>>
     ELSE IF pending[k] # NoAsk
       THEN \* ask()'s abort listener: the pending ask is still in the map
            /\ msgs' = Append(msgs, Cancel(pending[k].id, k))
            /\ IF FixCancel
                 THEN /\ pc' = [pc EXCEPT ![k] = "wcancel"]
                      /\ UNCHANGED <<pr, pending, belief, sig>>
                 ELSE /\ pending' = [pending EXCEPT ![k] = NoAsk]
                      /\ Done(k, "none")
            /\ UNCHANGED own
     ELSE \* lead() took the ask out of the map: the listener finds nothing to cancel, and
          \* the signal is aborted when lead() serves the ask (FixLeadSignals) or never seen
          /\ sig' = [sig EXCEPT ![k] = TRUE]
          /\ UNCHANGED <<pr, pending, msgs, own, belief, pc>>
  /\ UNCHANGED <<pr, alive, leader, settled, table, want, abortable, nid, cursor, waits, deferred,
                 granted, cancelled, ops, crashes, reassertAt, crashAt>>

\* The mirror after a follower's fset was answered: `if (ok) this.table.flocks.set(...)`, and with
\* FixMirror `else this.table.flocks.drop(owner)`.
Mirror(k, ok) ==
  IF ok THEN [table EXCEPT ![k] = FSet(table[k], k, want[k])[2]]
  ELSE IF FixMirror THEN [table EXCEPT ![k][k] = "none"]
  ELSE table

\* answered(), and what flockSet / flockWait do with the answer
Answer(k, m) ==
  IF pending[k].id # m.id
    THEN UNCHANGED <<pr, table, belief, pc, sig, pending, nid, msgs>>
    ELSE LET ok == m.res = "ok" IN
      CASE pc[k] = "set" ->
             /\ table' = Mirror(k, ok)
             /\ pending' = [pending EXCEPT ![k] = NoAsk]
             /\ Done(k, IF ok THEN Norm(want[k]) ELSE "none")
             /\ UNCHANGED <<pr, nid, msgs>>
        [] pc[k] = "wset" /\ ok ->
             /\ table' = Mirror(k, TRUE)
             /\ pending' = [pending EXCEPT ![k] = NoAsk]
             /\ Done(k, want[k])
             /\ UNCHANGED <<pr, nid, msgs>>
        [] pc[k] = "wset" ->
             \* `await this.ask({ op: 'fwait', ... }, blocking())`
             /\ table' = Mirror(k, FALSE)
             /\ Post(k, "fwait", want[k], <<>>)
             /\ pc' = [pc EXCEPT ![k] = "wwait"]
             /\ belief' = [belief EXCEPT ![k] = "none"]
             /\ UNCHANGED sig
        [] OTHER ->   \* wwait, wcancel: the grant, or EINTR
             /\ table' = IF ok THEN Mirror(k, TRUE) ELSE table
             /\ pending' = [pending EXCEPT ![k] = NoAsk]
             /\ Done(k, IF ok THEN want[k] ELSE "none")
             /\ UNCHANGED <<pr, nid, msgs>>

\* serve() of a remote ask on leader l: the table, the replies, the waits after
Serve(l, m) ==
  LET r == FSet(table[l], m.from, m.kind) IN
  IF m.op = "fset" \/ r[1] \/ m.id \in cancelled
    THEN [t |-> r[2],
          out |-> <<Reply(m.id, l, m.from, IF r[1] THEN "ok" ELSE IF m.op = "fset" THEN "no" ELSE "EINTR")>>,
          w |-> waits,
          g |-> granted \cup {<<m.id, IF r[1] THEN "ok" ELSE IF m.op = "fset" THEN "no" ELSE "EINTR">>}]
    ELSE [t |-> r[2], out |-> <<>>, w |-> waits \cup {[id |-> m.id, from |-> m.from, kind |-> m.kind]},
          g |-> granted]

\* receive() on kernel k, of the next message in the log
Receive(k) ==
  /\ Ready(k) /\ cursor[k] < Len(msgs)
  /\ cursor' = [cursor EXCEPT ![k] = @ + 1]
  /\ LET m == msgs[cursor[k] + 1] IN
     IF m.from = k THEN UNCHANGED <<pr, table, belief, pc, sig, pending, nid, msgs, waits, deferred,
                                    granted, cancelled>>
     ELSE IF m.t = "reassert"
       THEN \* reassert(): adopt my locks, ask my pending asks again
            /\ msgs' = msgs
                   \o (IF table[k][k] # "none"
                         THEN <<M("adopt", NoId, k, NoK, "none", table[k][k], "none")>> ELSE <<>>)
                   \o (IF pending[k] # NoAsk THEN <<AskMsg(pending[k].id, k, pending[k])>> ELSE <<>>)
                   \o (IF FixCancel /\ pc[k] = "wcancel" THEN <<Cancel(pending[k].id, k)>> ELSE <<>>)
            /\ UNCHANGED <<pr, table, belief, pc, sig, pending, nid, waits, deferred, granted, cancelled>>
     ELSE IF m.to # NoK
       THEN IF m.to = k /\ m.t = "reply"
              THEN /\ Answer(k, m) /\ UNCHANGED <<pr, waits, deferred, granted, cancelled>>
              ELSE UNCHANGED <<pr, table, belief, pc, sig, pending, nid, msgs, waits, deferred, granted,
                               cancelled>>
     ELSE IF leader # k
       THEN UNCHANGED <<pr, table, belief, pc, sig, pending, nid, msgs, waits, deferred, granted,
                        cancelled>>
     ELSE IF m.t = "adopt"
       THEN /\ table' = [table EXCEPT ![k] = FSet(table[k], m.from, m.kind)[2]]
            /\ UNCHANGED <<pr, belief, pc, sig, pending, nid, msgs, waits, deferred, granted, cancelled>>
     ELSE IF m.t = "cancel"
       THEN LET ws == {w \in waits : w.id = m.id} IN
            IF ws # {}
              THEN /\ waits' = waits \ ws
                   /\ msgs' = Append(msgs, Reply(m.id, k, m.from, "EINTR"))
                   /\ granted' = granted \cup {<<m.id, "EINTR">>}
                   /\ UNCHANGED <<pr, table, belief, pc, sig, pending, nid, deferred, cancelled>>
              ELSE /\ cancelled' = IF FixCancel /\ ~Known(m.id) /\ (~FixStaleCancel \/ Deferred(m.id))
                                     THEN cancelled \cup {m.id} ELSE cancelled
                   /\ UNCHANGED <<pr, table, belief, pc, sig, pending, nid, msgs, waits, deferred, granted>>
     ELSE \* an ask: request()
       IF Known(m.id)
         THEN /\ msgs' = Append(msgs, Reply(m.id, k, m.from, KnownRes(m.id)))
              /\ UNCHANGED <<pr, table, belief, pc, sig, pending, nid, waits, deferred, granted, cancelled>>
       ELSE IF ~settled
         THEN /\ deferred' = Append(deferred, m)
              /\ UNCHANGED <<pr, table, belief, pc, sig, pending, nid, msgs, waits, granted, cancelled>>
       ELSE LET s == Serve(k, m) IN
            /\ table' = [table EXCEPT ![k] = s.t]
            /\ msgs' = msgs \o s.out
            /\ waits' = s.w
            /\ granted' = s.g
            /\ cancelled' = cancelled \ {m.id}
            /\ UNCHANGED <<pr, belief, pc, sig, pending, nid, deferred>>
  /\ UNCHANGED <<pr, alive, leader, settled, want, abortable, own, ops, crashes, reassertAt, crashAt>>

\* lead(), once settled: its own pending asks, served as
\* `serve(p.ask, this.kernel, undefined, p.signal)`
ServeOwn(l) ==
  /\ alive[l] /\ leader = l /\ settled /\ own[l] # NoAsk
  /\ own' = [own EXCEPT ![l] = NoAsk]
  /\ LET a == own[l]
         r == FSet(table[l], l, a.kind) IN
     IF pc[l] = "wcancel"
       THEN \* FixCancel: lead() answers a cancelled ask of its own with EINTR
            /\ Done(l, "none") /\ UNCHANGED <<pr, table, abortable>>
       ELSE
     /\ table' = [table EXCEPT ![l] = r[2]]
     /\ CASE r[1] -> Done(l, Norm(a.kind))
          [] a.op = "fset" /\ pc[l] = "set" -> Done(l, "none")
          [] FixLeadSignals /\ sig[l] ->
               \* FlockTable.wait with the process's signal, aborted already: EINTR
               Done(l, "none")
          [] OTHER ->
               \* a wait (or the fset of flockWait, which asks fwait next: ask() serves it here
               \* too): FlockTable.wait with the process's signal (FixLeadSignals), or with the
               \* signal of an ask without an id, never aborted
               /\ pc' = [pc EXCEPT ![l] = "lwait"]
               /\ belief' = [belief EXCEPT ![l] = "none"]
               /\ UNCHANGED sig
     /\ abortable' = [abortable EXCEPT ![l] = FixLeadSignals]
  /\ UNCHANGED <<pr, alive, leader, settled, want, pending, nid, msgs, cursor, waits, deferred, granted,
                 cancelled, ops, crashes, reassertAt, crashAt>>

\* request()s that waited for settled, in order
ServeDeferred(l) ==
  /\ alive[l] /\ leader = l /\ settled /\ own[l] = NoAsk /\ deferred # <<>>
  /\ LET s == Serve(l, Head(deferred)) IN
     /\ table' = [table EXCEPT ![l] = s.t]
     /\ msgs' = msgs \o s.out
     /\ waits' = s.w
     /\ granted' = s.g
  /\ deferred' = Tail(deferred)
  /\ cancelled' = IF \E d \in 2..Len(deferred) : deferred[d].id = Head(deferred).id THEN cancelled
                  ELSE cancelled \ {Head(deferred).id}
  /\ UNCHANGED <<pr, alive, leader, settled, belief, pc, want, sig, abortable, pending, nid, cursor,
                 own, ops, crashes, reassertAt, crashAt>>

\* FlockTable.wait of a remote ask, woken by a drop, finds the lock free
Wake(l, w) ==
  /\ alive[l] /\ ~Serving(l) /\ leader = l /\ w \in waits
  /\ LET r == FSet(table[l], w.from, w.kind) IN
     /\ r[1]
     /\ table' = [table EXCEPT ![l] = r[2]]
  /\ waits' = waits \ {w}
  /\ msgs' = Append(msgs, Reply(w.id, l, w.from, "ok"))
  /\ granted' = granted \cup {<<w.id, "ok">>}
  /\ pr' = IF w.id \in pr.stale
            THEN [pr EXCEPT !.leaked = @ \cup {w.from}, !.stale = @ \ {w.id}, !.late = @ \ {w.id},
                            !.took = @ \/ w.id \in pr.late]
            ELSE pr
  /\ UNCHANGED <<alive, leader, settled, belief, pc, want, sig, abortable, pending, nid, cursor,
                 deferred, cancelled, own, ops, crashes, reassertAt, crashAt>>

\* a FlockTable.wait a drop woke, whose signal prune() aborted after, finds the lock taken: EINTR
LateFail(l, w) ==
  /\ alive[l] /\ ~Serving(l) /\ leader = l /\ w \in waits /\ w.id \in pr.late
  /\ ~FSet(table[l], w.from, w.kind)[1]
  /\ waits' = waits \ {w}
  /\ msgs' = Append(msgs, Reply(w.id, l, w.from, "EINTR"))
  /\ granted' = granted \cup {<<w.id, "EINTR">>}
  /\ pr' = [pr EXCEPT !.late = @ \ {w.id}, !.stale = @ \ {w.id}]
  /\ UNCHANGED <<table, alive, leader, settled, belief, pc, want, sig, abortable, pending, nid,
                 cursor, deferred, cancelled, own, ops, crashes, reassertAt, crashAt>>

\* the leader's own process, blocked in FlockTable.wait, finds the lock free
LocalWake(l) ==
  /\ alive[l] /\ ~Serving(l) /\ leader = l /\ pc[l] = "lwait"
  /\ LET r == FSet(table[l], l, want[l]) IN
     /\ r[1]
     /\ table' = [table EXCEPT ![l] = r[2]]
  /\ Done(l, want[l])
  /\ UNCHANGED <<pr, alive, leader, settled, want, abortable, pending, nid, msgs, cursor, waits,
                 deferred, granted, cancelled, own, ops, crashes, reassertAt, crashAt>>

\* the leader's tab closes: its processes, its table, its waits go with it
Crash(l) ==
  /\ alive[l] /\ leader = l /\ crashes < MaxCrashes
  /\ alive' = [alive EXCEPT ![l] = FALSE]
  /\ leader' = NoK
  /\ crashes' = crashes + 1
  /\ crashAt' = Len(msgs)
  /\ waits' = {} /\ deferred' = <<>> /\ granted' = {} /\ cancelled' = {}
  /\ pr' = [pr EXCEPT !.reg[l] = FALSE, !.seen = {}, !.on = FALSE, !.snap = {},
                      !.stale = {}, !.leaked = {}, !.late = {}, !.aborted = {}, !.dep = <<>>,
                      !.cut = [k \in Kernels |-> 0]]
  /\ UNCHANGED <<settled, table, belief, pc, want, sig, abortable, pending, nid, msgs, cursor, own,
                 ops, reassertAt>>

\* lead(): the next kernel gets the Web Lock
Lead(k) ==
  /\ leader = NoK /\ alive[k] /\ ~Draining(k)
  /\ Timing => cursor[k] >= crashAt
  /\ leader' = k
  /\ settled' = FALSE
  /\ msgs' = Append(msgs, M("reassert", NoId, k, NoK, "none", "none", "none"))
  /\ reassertAt' = Len(msgs) + 1
  /\ own' = [own EXCEPT ![k] = pending[k]]
  /\ pending' = [pending EXCEPT ![k] = NoAsk]
  /\ UNCHANGED <<pr, alive, table, belief, pc, want, sig, abortable, nid, cursor, waits, deferred,
                 granted, cancelled, ops, crashes, crashAt>>

\* ANNOUNCE_WAIT_MS after lead(): every follower read the reassert, and its adopt arrived
Settle(l) ==
  /\ alive[l] /\ leader = l /\ ~settled
  /\ \A k \in Kernels : (alive[k] /\ k # l) => cursor[k] >= reassertAt
  /\ \A i \in (reassertAt + 1)..Len(msgs) : msgs[i].t = "adopt" => cursor[l] >= i
  /\ settled' = TRUE
  /\ UNCHANGED <<pr, alive, leader, table, belief, pc, want, sig, abortable, pending, nid, msgs, cursor,
                 waits, deferred, granted, cancelled, own, ops, crashes, reassertAt, crashAt>>

Others == <<alive, leader, settled, belief, pc, want, sig, abortable, pending, nid, msgs, cursor,
            deferred, granted, cancelled, own, ops, crashes, reassertAt, crashAt>>

\* the lock manager registers kernel k's alive lock, requested in the constructor
Register(k) ==
  /\ alive[k] /\ ~pr.reg[k]
  /\ pr' = [pr EXCEPT !.reg[k] = TRUE]
  /\ UNCHANGED <<table, waits>> /\ UNCHANGED Others

\* the remote kernels the leader's prune() looks at: ownerOf and tokens, made when the leader
\* reads an ask or an adopt of the kernel after its lead() and since prune() last dropped it
Tracked(l) ==
  {o \in Kernels \ ({l} \cup pr.leaked) :
     \/ table[l][o] # "none"
     \/ \E w \in waits : w.from = o
     \/ \E i \in ((IF reassertAt > pr.cut[o] THEN reassertAt ELSE pr.cut[o]) + 1)..cursor[l] :
          msgs[i].from = o /\ msgs[i].t \in {"ask", "adopt"}}

\* prune()'s locks.query() answers
PruneQuery(l) ==
  /\ Pruning /\ alive[l] /\ leader = l /\ ~Draining(l) /\ ~pr.on
  /\ Tracked(l) # {}
  /\ pr' = [pr EXCEPT !.on = TRUE, !.snap = {k \in Kernels : pr.reg[k]}]
  /\ UNCHANGED <<table, waits>> /\ UNCHANGED Others

\* prune()'s loop over the kernels it tracks then: drop those whose alive lock the answer lacked
RECURSIVE SeqOf(_)
SeqOf(S) == IF S = {} THEN <<>> ELSE LET x == CHOOSE y \in S : TRUE IN <<x>> \o SeqOf(S \ {x})
InSeq(x, q) == \E i \in 1..Len(q) : q[i] = x

\* prune()'s loop. A kernel listed before and missing now has gone: its seenAt entry joins
\* `departed`, which keeps the last SeenKeep of them, so a late ask of one is still known.
\* With FixAbortFirst, abortGone() aborts the gone kernels' waits before the loop drops any lock.
\* Without it the drops came first: a drop of a lock on the file woke every wait on it, which took
\* its abort listener away, so the waits the abort was for stay, `late`, under forgotten tokens
PruneRun(l) ==
  /\ alive[l] /\ leader = l /\ ~Draining(l) /\ pr.on
  /\ LET gone == {o \in Tracked(l) : o \notin pr.snap}
         left == IF FixAbortSeen THEN {o \in Kernels \ {l} : o \in pr.seen /\ o \notin pr.snap}
                 ELSE gone
         ws == {w \in waits : w.from \in gone}
         ab == IF FixAbortWaits THEN {w \in ws : w.from \in left} ELSE {}
         dropped == \E o \in gone : table[l][o] # "none"
         late == IF ~FixAbortFirst /\ dropped THEN ab ELSE {}
         new == {o \in Kernels \ {l} : o \in pr.seen /\ o \notin pr.snap /\ ~InSeq(o, pr.dep)}
         d2 == pr.dep \o SeqOf(new)
         n == IF Len(d2) > SeenKeep THEN Len(d2) - SeenKeep ELSE 0
         out == {d2[i] : i \in 1..n}
     IN /\ table' = [table EXCEPT ![l] = [o \in Kernels |-> IF o \in gone THEN "none"
                                                         ELSE table[l][o]]]
        /\ waits' = waits \ (ab \ late)
        /\ pr' = [pr EXCEPT !.on = FALSE, !.seen = (@ \cup pr.snap) \ out,
                            !.dep = SubSeq(d2, n + 1, Len(d2)),
                            !.aborted = @ \cup {w.from : w \in ab},
                            !.stale = @ \cup {w.id : w \in (ws \ ab) \cup late},
                            !.late = @ \cup {w.id : w \in late},
                            !.cut = [o \in Kernels |-> IF o \in gone THEN cursor[l] ELSE @[o]]]
  /\ UNCHANGED Others

\* a follower's tab closes: its alive lock passes on, its posts in flight are still delivered
FollowerClose(k) ==
  /\ alive[k] /\ leader # k /\ pr.closes < MaxCloses
  /\ Observed => (leader = NoK \/ k \notin Tracked(leader) \/ k \in pr.seen)
  /\ alive' = [alive EXCEPT ![k] = FALSE]
  /\ pr' = [pr EXCEPT !.reg[k] = FALSE, !.closes = @ + 1]
  /\ UNCHANGED <<table, waits, leader, settled, belief, pc, want, sig, abortable, pending, nid,
                 msgs, cursor, deferred, granted, cancelled, own, ops, crashes, reassertAt, crashAt>>

System ==
  \/ \E k \in Kernels : Receive(k) \/ ServeOwn(k) \/ ServeDeferred(k) \/ LocalWake(k) \/ Lead(k)
                        \/ Settle(k) \/ Register(k) \/ PruneQuery(k) \/ PruneRun(k)
  \/ \E k \in Kernels, w \in waits : Wake(k, w) \/ LateFail(k, w)

Next ==
  \/ System
  \/ \E k \in Kernels : Signal(k) \/ Crash(k) \/ FollowerClose(k)
  \/ \E k \in Kernels, w \in Wants : StartSet(k, w) \/ StartWait(k, w)

Fairness ==
  /\ \A k \in Kernels : WF_vars(Receive(k)) /\ WF_vars(ServeOwn(k)) /\ WF_vars(ServeDeferred(k))
                        /\ WF_vars(LocalWake(k)) /\ WF_vars(Settle(k)) /\ WF_vars(Register(k))
                        /\ WF_vars(PruneQuery(k)) /\ WF_vars(PruneRun(k))
  /\ WF_vars(\E k \in Kernels : Lead(k))
  /\ WF_vars(\E k \in Kernels, w \in waits : Wake(k, w) \/ LateFail(k, w))

Followers == Permutations(Kernels \ {First})

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ leader \in Kernels \cup {NoK}
  /\ \A k \in Kernels : belief[k] \in Kinds /\ \A o \in Kernels : table[k][o] \in Kinds
  /\ \A k \in Kernels : pc[k] \in {"idle", "set", "wset", "wwait", "wcancel", "lwait"}

\* What process k holds, as far as it knows: only between calls.
Holds(k) == IF alive[k] /\ pc[k] = "idle" THEN belief[k] ELSE "none"

Exclusion ==
  \A a, b \in Kernels : (a # b /\ Holds(a) = "exclusive") => Holds(b) = "none"

Quiet ==
  /\ leader # NoK /\ settled /\ own[leader] = NoAsk /\ deferred = <<>>
  /\ \A k \in Kernels : alive[k] => (pc[k] = "idle" /\ cursor[k] = Len(msgs))

Agree ==
  Quiet => /\ \A w \in waits : ~alive[w.from]
           /\ \A k \in Kernels : alive[k] => table[leader][k] = belief[k]

\* An aborted controller for an ask not served yet does not outlive the requests for its id.
Bounded == Quiet => cancelled = {}

\* the locks and waits of a kernel whose tab closed go, at the leader that tracks them
Freed == \A k \in Kernels :
  ~alive[k] ~> (leader = NoK \/ (table[leader][k] = "none" /\ \A w \in waits : w.from # k))

\* prune() aborts the waits only of a kernel whose tab closed
AbortedClosed == \A k \in pr.aborted : ~alive[k]

\* a FlockTable.wait prune() aborted never takes the lock
AbortStops == ~pr.took

Interruptible == \A k \in Kernels : sig[k] ~> (pc[k] = "idle" \/ ~alive[k])
====
