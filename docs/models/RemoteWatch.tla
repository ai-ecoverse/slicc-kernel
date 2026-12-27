---- MODULE RemoteWatch ----
(* How tabs on one OPFS root find each other, declare a tab gone, and ask the tabs that hold a file
   open to keep it while another tab removes it: RemoteWatch in src/fs/remote.ts, its callers in
   src/fs/unlinked.ts (peerKeep, undoing), the keep handlers of src/launcher.ts (peerKept), and
   the open that announces a hold (heldOpen in src/realm/sync-fs-dispatch.ts).

   Each tab has a RemoteWatch: a BroadcastChannel and an alive Web Lock `<root>:watch:<tab>`.
   One file, f. The channel is a FIFO from each tab to each other one, and nothing orders the
   FIFOs, so a message is read after a later one from another tab; a message is delivered to the
   tabs whose channel was open when it was posted, and to a closed tab not at all. Steps:
     Boot                  the constructor: the alive lock is requested, the hello is posted
     LockGrant             the lock manager registers the alive lock and grants it (`granted`)
     JoinQuery / JoinTimer / JoinMetAll / JoinDone
                           join(): the query, then the wait for met or ANNOUNCE_WAIT_MS, then the
                           flushes pending at that moment; `settled`
     BootDone              reconcile()'s peered() at boot, after which a program runs
     Receive               receive() of the next message from one tab: hello (greeted: arrived,
                           then `flushing`), flushing (flushingAt), here (flushedAt, arrived),
                           holds (heldBy and its ack), an ack (acked), keeping and kept
                           (keepOne with peerKept's keeping and kept)
     Answer                greeted()'s answer once quiet() resolves: `here`, then myHolds
     MournQuery / MournGrant
                           mourn(): its query, then its lock request for the peer's alive lock,
                           granted when the peer's tab has closed (the callback: the peer is gone)
     Open / CloseFile      an open of the existing f (heldOpen, announceHold: hold() waits for
                           the acks of the peers), the close (released: hold() drops f)
     AckTimeout            acks()'s timer: missed, done, prune()
     PruneWrite / PruneRun wrote() at least PRUNE_EVERY_MS after the last prune: prune()'s
                           query, then its loop
     RmCheck / KeepTimeout / RmAside / KeptTimeout / RmDone
                           rm f: askPeers()'s shared() and heldWithin, the `keeping` asks and
                           their caps, peerKeep()'s setAside() and the removal, undoing()'s `kept`
                           asks (with
                           SHARED_ACK_MS, never in the model, when the file is kept for more than
                           one holder, the remover's own handles included), and their end
                           Between the answers and setAside() the rm waits for its turn in its
                           own tab (CheckedTarget), for at most PEER_RENAME_MS from the ask, so
                           inside the holder's gate. peerKeep() then looks again: a holder that
                           was not asked, or a later turn, gives the answers back and asks
                           anew. That repeats RmCheck and is not modelled.
     Close                 a tab closes at any point: its locks pass on, its messages in flight
                           are still delivered, messages to it are lost
   A recount() that finds the root shared calls the launcher's crowd callback, whose
   announceHeld() hold()s f if the tab holds it: Recount.

   Promises:
     HeldKept         a file another tab holds open (its open returned) is set aside for it when
                      a tab removes it: the remover's heldWithin has every holder
     GoneOnlyClosed   a tab declares gone (mourn's callback, prune) only a tab that has closed
     GoneNotWaited    no wait (an open's acks, a keep ask) waits on a tab declared gone, and
                      prune() ends the waits pending on a tab it drops. Gone means proven by a
                      granted mourn; a keep asked of a tab prune() dropped later still waits
                      main's cap, since it may be alive (#2480)
     Boots            every tab finishes booting, or closes
     ProvenClosed     a tab remembered as gone (`departed` in the code, `proven` here) has
                      closed: only mourn()'s grant of its alive lock, which this tab saw held
                      before, proves it; a prune() that misses the lock, a timeout or a lock
                      never seen proves nothing. RemoteWatchLegacy.cfg checks it with a tab of an
                      older kernel, whose messages may be read before its lock is registered
     KeepEnds         a remove's keep asks end without their caps, and so does a kept file's
                      shared ask (SHARED_ACK_MS, 24 h), including those asked after the holder's
                      release is proven; under Observed (below)
     GateOpens        a holder's gate for another tab's keeping opens without PEER_GATE_MS

   The fixes, each a constant. RemoteWatch.cfg and the other configurations without Broken in
   their name have them all; RemoteWatchBroken<Fix>.cfg is the model without that one, and must
   break. Eight are on main:
     FixAliveFirst    join() queries only once the alive lock is granted (#912)
     FixFlushMourn    flushingAt() mourns the peer, and a mourn that finds no lock ends the
                      peer's flush (flushedAt), so a peer that closes between `flushing` and
                      `here` does not hold peered() for ever (#1556, #1557)
     FixPruneWaits    prune() ends the waits on a tab it drops (#1668)
     FixPruneKnown    prune() drops only tabs it knew before its query; found with this model
     FixGrantFirst    a tab posts nothing on the watch channel (post()) until its alive lock is
                      granted (send(), in the lock's callback), so a tab that reads a message from
                      it finds its lock in a later query until it closes, whatever order the
                      browser delivers lock requests and channel messages in; what it posts
                      before it closes unsent is never sent (#2458)
     FixAskGone       a tab proven gone is remembered (`departed`, only in mourn()'s callback:
                      its alive lock was granted to this tab, so it released it): ask() to it
                      ends at once, and holds from it are ignored; found with this model. A tab
                      prune() drops on a query that missed its lock is not remembered: a query
                      or a timeout is no proof that a tab sharing the root, such as one of an
                      older kernel, has gone
     FixJoinAll       join() waits until every tab whose alive lock its query saw has said hello,
                      flushing or here, or has closed (it mourns each, and the mourn ends the
                      wait), up to JOIN_WAIT_MS, and not for the first answer only; found
                      with this model
     FixProven        only mourn()'s grant marks a tab departed, not prune(), and only when its
                      query saw the lock held: a pending request of that name may be another
                      tab's mourn, or an owner that never held it, so mourn() treats it as no
                      lock at all and leaves the tab to prune(), reversibly (#2436 review); its
                      Broken configuration, a departure made permanent by a bare miss, breaks
                      ProvenClosed with an older kernel's tab
   And assumptions, of which three have their Broken configuration:
     Observed         every holder's alive lock is seen by a mourn() of every other tab before
                      the holder closes (its messages read, the mourn's query answered). Without
                      it, nothing proves such a holder gone, and a keep asked of it waits its cap,
                      24 h for a shared kept file, as on main (#2480):
                      RemoteWatchBrokenObserved.cfg. Only RemoteWatchLive.cfg assumes it
     Timing           a tab has read what a peer posted before closing by the time it is granted
                      that peer's alive lock (LockService's)
     Prompt           a live tab answers within ANNOUNCE_WAIT_MS (and so within join()'s wait),
                      so acks()'s and join()'s timers and a keep ask's cap end only waits on
                      closed tabs; and a Web Locks
                      query answers before the tab asking, or the tab it asks about, has booted
   and two the model always makes: locks are registered in the order they were requested (LockGrant waits for the tabs
   up when its tab booted); and the rest of a boot after peered() lets the messages already
   posted to the tab be read before a program runs (BootDone).
   Every tab runs the current protocol, except Legacy's, whose messages may be read before its
   alive lock is registered (RemoteWatchLegacy.cfg checks only ProvenClosed with one: prune() can
   still drop it, as on main, but not for good). An older kernel without keeps or flushing is
   outside the model. RemoteWatchBrokenNeverProven.cfg must reach a proven departure, so the
   proven path is not vacuous.

   Left out: watch announcements (announce(), `others`), renames (renamingTree, heardRename),
   `silent` and `holders` (every peer answers, every peer keeps), the file ids, rename over
   (a missing keeping answer makes it EBUSY, which keeps the file), the path gates' own
   contention, mourn()'s retries (a tab whose message was read has its lock registered, so a
   mourn that finds no lock finds a closed tab), LockService's shared(), which also makes an
   open announce its hold (hold() then sends nothing while the tab has no peer), and the second
   announceHeld() after the ids are bound. An ack nobody waits for is not sent. Two concurrent
   prune()s are one.

   Bounds: three tabs for RemoteWatch.cfg (two up, sharing the root, one holding f, and one
   joining that removes it; one close, one write-prune, keep asks after the remover's look left
   out: they change no membership), 3.6 M states, 80 s and 410 MB on one core. RemoteWatchLive.cfg
   checks the liveness properties with two tabs (one up, one joining; both may hold f, the
   joiner removes it) and the keep asks; RemoteWatchJoin.cfg checks Boots with two tabs booting
   at once. Each Broken configuration is the fewest tabs and steps that break it. By hand
   (npx everystate -workers 4): RemoteWatch.cfg with keep asks and the joiner holding f too
   (3.3 M states) holds, so does RemoteWatch.cfg with two closes (9.9 M states, 2.7 GB), and so
   does Boots with three tabs, two of them joining (1.7 M states, 3.2 GB).

   Code (compared with this model; `npm run models -- --stamp RemoteWatch` after comparing again):
     src/fs/remote.ts RemoteWatch.constructor 77c47c07
     src/fs/remote.ts RemoteWatch.post 4ece7309
     src/fs/remote.ts RemoteWatch.send 1d4426ff
     src/fs/remote.ts RemoteWatch.join 563a8bc9
     src/fs/remote.ts RemoteWatch.answered 615341c2
     src/fs/remote.ts RemoteWatch.flushingAt 404830b6
     src/fs/remote.ts RemoteWatch.flushedAt 024d0f3c
     src/fs/remote.ts RemoteWatch.peered 26ea5f8e
     src/fs/remote.ts RemoteWatch.crowded eb1491e4
     src/fs/remote.ts RemoteWatch.recount 5004bd48
     src/fs/remote.ts RemoteWatch.receive 720efff1
     src/fs/remote.ts RemoteWatch.arrived ae8c2b77
     src/fs/remote.ts RemoteWatch.mourn e9ca0065
     src/fs/remote.ts RemoteWatch.greeted f1c8b657
     src/fs/remote.ts RemoteWatch.holdsHeard 1681527d
     src/fs/remote.ts RemoteWatch.keepOne 87ae0c86
     src/fs/remote.ts RemoteWatch.heldBy cd79cf75
     src/fs/remote.ts RemoteWatch.hold 8763aae7
     src/fs/remote.ts RemoteWatch.sendHolds 8449f75f
     src/fs/remote.ts RemoteWatch.heldWithin 38de1e6f
     src/fs/remote.ts RemoteWatch.ask ecedfd32
     src/fs/remote.ts RemoteWatch.acked a8f861c9
     src/fs/remote.ts RemoteWatch.prune afcc7c7f
     src/fs/remote.ts RemoteWatch.wrote 67a3773f
     src/fs/remote.ts RemoteWatch.acks 6d4e9f43
     src/fs/unlinked.ts UnlinkedKeeper.askPeers af6d65b8
     src/fs/unlinked.ts UnlinkedKeeper.peerKeep d3404a29
     src/fs/unlinked.ts UnlinkedKeeper.setAside b0f5281a
     src/fs/unlinked.ts UnlinkedKeeper.asideOne ab66a2a4
     src/fs/unlinked.ts UnlinkedKeeper.undoing 368810c4
     src/fs/opfs.ts OpfsFs.shared 438c05cd
     src/fs/opfs.ts OpfsFs.committed 04043c6d
     src/launcher.ts Launcher.peerKept 4114d8c0
     src/launcher.ts Launcher.announceHeld 8473e378
     src/launcher.ts Launcher.flushingPeers d5a43ddc
     src/launcher.ts Launcher.released 4789972f
     src/realm/sync-fs-dispatch.ts heldOpen 7a73d910
*)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Tabs, Old, Holders, Removers, Writers, MaxCloses, MaxPrunes,
          KeepAsks, FixAliveFirst, FixFlushMourn, FixPruneWaits, FixJoinAll, FixPruneKnown, FixAskGone,
          FixGrantFirst, FixProven, Timing, Prompt, Observed, Legacy

Up == "up"
Closed == "closed"

VARIABLES status, lock, inbox, helloTo, local, exists, dropped, wrongGone, closes, prunes

vars == <<status, lock, inbox, helloTo, local, exists, dropped, wrongGone, closes, prunes>>

Fresh == [peers |-> {}, flushes |-> {}, mpend |-> {}, mq |-> {}, holds |-> {}, mine |-> FALSE,
          holding |-> "no", waitLeft |-> {}, answer |-> {},
          join |-> "start", jflush |-> {}, unheard |-> {}, booted |-> FALSE, goneK |-> {},
          gate |-> {}, rm |-> "idle", asked |-> {}, keepLeft |-> {}, keptLeft |-> {},
          shared |-> FALSE, departed |-> {}, proven |-> {}, stale |-> FALSE, pruning |-> FALSE, snap |-> {}, cand |-> {}]

OldTab(x) == [Fresh EXCEPT !.peers = Old \ {x}, !.mq = Old \ {x}, !.join = "done",
                           !.booted = TRUE]

Init ==
  /\ status = [t \in Tabs |-> IF t \in Old THEN Up ELSE "off"]
  /\ lock = [t \in Tabs |-> t \in Old]
  /\ inbox = [f \in Tabs |-> [t \in Tabs |-> <<>>]]
  /\ helloTo = [t \in Tabs |-> {}]
  /\ local = [t \in Tabs |-> IF t \in Old THEN OldTab(t) ELSE Fresh]
  /\ exists = TRUE
  /\ dropped = FALSE
  /\ wrongGone = FALSE
  /\ closes = 0
  /\ prunes = 0

Crowded(l) == l.join # "done" \/ l.peers # {}

R(l, out) == [l |-> l, out |-> out]

To(t, m) == [to |-> t, m |-> m]
All(m) == [to |-> "all", m |-> m]

RECURSIVE PostAll(_, _, _)
PostAll(box, x, out) ==
  IF out = <<>> THEN box
  ELSE LET e == Head(out)
           ds == IF e.to = "all" THEN {u \in Tabs : u # x /\ status[u] = Up}
                 ELSE IF e.to # x /\ status[e.to] = Up THEN {e.to} ELSE {}
       IN PostAll([box EXCEPT ![x] = [u \in Tabs |-> IF u \in ds THEN Append(box[x][u], e.m)
                                                      ELSE box[x][u]]], x, Tail(out))

SendHolds(l, add, w) == R(l, <<All([t |-> "holds", add |-> add, w |-> w])>>)

Hold(l, add, w) ==
  LET changed == IF add THEN ~l.mine ELSE l.mine
      l1 == [l EXCEPT !.mine = add]
  IN IF ~changed \/ l.peers = {} THEN R(l1, <<>>) ELSE SendHolds(l1, add, w)

Recount(l) ==
  IF Crowded(l) /\ l.holding \in {"opening", "yes"} /\ ~l.mine THEN Hold(l, TRUE, FALSE) ELSE R(l, <<>>)

Mourn(l, t) == IF t \in l.mpend \cup l.mq THEN l ELSE [l EXCEPT !.mpend = @ \cup {t}]

HeardFrom(l, t) == [l EXCEPT !.unheard = @ \ {t}]

Arrive(l, t) == Recount(Mourn(HeardFrom([l EXCEPT !.peers = @ \cup {t}], t), t))

Resolve(l) ==
  IF l.holding = "opening" /\ l.waitLeft = {} THEN [l EXCEPT !.holding = "yes"]
  ELSE l

Unwait(l, t) ==
  Resolve([l EXCEPT !.waitLeft = @ \ {t}, !.keepLeft = @ \ {t}, !.keptLeft = @ \ {t}])

Left(l, t) == [l EXCEPT !.goneK = @ \cup {t}, !.gate = @ \ {t}]

Met(l) == IF l.join = "wait" /\ ~FixJoinAll THEN [l EXCEPT !.join = "flush", !.jflush = l.flushes] ELSE l

RECURSIVE MournAll(_, _)
MournAll(l, S) == IF S = {} THEN l
                  ELSE LET t == CHOOSE u \in S : TRUE IN MournAll(Mourn(l, t), S \ {t})

StartPrune(l) ==
  IF l.pruning THEN l
  ELSE [l EXCEPT !.pruning = TRUE, !.snap = {u \in Tabs : lock[u]}, !.cand = l.peers \cup l.holds]

RECURSIVE Asks(_, _)
Asks(S, m) == IF S = {} THEN <<>>
              ELSE LET t == CHOOSE u \in S : TRUE IN <<To(t, m)>> \o Asks(S \ {t}, m)

Step(x, r) ==
  /\ local' = [local EXCEPT ![x] = r.l]
  /\ inbox' = PostAll(inbox, x, r.out)

Boot(t) ==
  /\ status[t] = "off"
  /\ status' = [status EXCEPT ![t] = Up]
  /\ helloTo' = [helloTo EXCEPT ![t] = {u \in Tabs : u # t /\ status[u] = Up}]
  /\ inbox' = PostAll(inbox, t, <<All([t |-> "hello"])>>)
  /\ UNCHANGED <<lock, local, exists, dropped, wrongGone, closes, prunes>>

LockGrant(t) ==
  /\ status[t] = Up /\ ~lock[t]
  /\ \A u \in helloTo[t] : lock[u] \/ status[u] = Closed
  /\ lock' = [lock EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<status, inbox, helloTo, local, exists, dropped, wrongGone, closes, prunes>>

JoinQuery(t) ==
  LET l == local[t]
      others == {u \in Tabs \ {t} : lock[u]}
  IN
  /\ status[t] = Up /\ l.join = "start"
  /\ FixAliveFirst => lock[t]
  /\ IF others = {} \/ (~FixJoinAll /\ l.peers # {})
       THEN Step(t, Recount([l EXCEPT !.join = "done"]))
       ELSE IF ~FixJoinAll THEN Step(t, R([l EXCEPT !.join = "wait"], <<>>))
       ELSE Step(t, R(MournAll([l EXCEPT !.join = "wait",
                                         !.unheard = others \ (l.peers \cup l.flushes)], others), <<>>))
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

JoinTimer(t) ==
  LET l == local[t] IN
  /\ status[t] = Up /\ l.join = "wait"
  /\ Prompt => \A u \in (IF FixJoinAll THEN l.unheard ELSE helloTo[t]) : status[u] = Closed
  /\ local' = [local EXCEPT ![t] = [l EXCEPT !.join = "flush", !.jflush = l.flushes, !.unheard = {}]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

JoinMetAll(t) ==
  LET l == local[t] IN
  /\ FixJoinAll /\ status[t] = Up /\ l.join = "wait" /\ l.unheard = {}
  /\ local' = [local EXCEPT ![t] = [l EXCEPT !.join = "flush", !.jflush = l.flushes, !.unheard = {}]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

JoinDone(t) ==
  LET l == local[t] IN
  /\ status[t] = Up /\ l.join = "flush" /\ l.jflush \cap l.flushes = {}
  /\ Step(t, Recount([l EXCEPT !.join = "done", !.jflush = {}]))
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

BootDone(t) ==
  LET l == local[t] IN
  /\ status[t] = Up /\ l.join = "done" /\ l.flushes = {} /\ ~l.booted /\ lock[t]
  /\ Prompt => l.mpend = {} /\ \A x \in Tabs : status[x] = Up => t \notin local[x].mpend
  /\ \A u \in Tabs : inbox[u][t] = <<>>
  /\ local' = [local EXCEPT ![t] = [l EXCEPT !.booted = TRUE]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

Handle(x, t, m) ==
  LET l == local[x] IN
  CASE m.t = "hello" ->
         LET a == Arrive(l, t) IN
         R([a.l EXCEPT !.answer = @ \cup {t}], a.out \o <<To(t, [t |-> "flushing"])>>)
    [] m.t = "flushing" ->
         R(Met(IF t \in l.flushes THEN l
               ELSE LET l1 == HeardFrom([l EXCEPT !.flushes = @ \cup {t}], t) IN
                    IF FixFlushMourn THEN Mourn(l1, t) ELSE l1), <<>>)
    [] m.t = "here" ->
         LET a == Arrive([l EXCEPT !.flushes = @ \ {t}], t) IN R(Met(a.l), a.out)
    [] m.t = "holds" ->
         R(IF FixAskGone /\ t \in l.proven THEN l
           ELSE [l EXCEPT !.holds = IF m.add THEN @ \cup {t} ELSE @ \ {t}],
           IF m.w THEN <<To(t, [t |-> "hack"])>> ELSE <<>>)
    [] m.t = "hack" ->
         R(IF l.holding = "opening" THEN Resolve([l EXCEPT !.waitLeft = @ \ {t}]) ELSE l, <<>>)
    [] m.t = "keeping" ->
         R(IF t \in l.goneK THEN l ELSE [l EXCEPT !.gate = @ \cup {t}],
           <<To(t, [t |-> "kack", of |-> "keeping"])>>)
    [] m.t = "kept" ->
         R([l EXCEPT !.gate = @ \ {t}], <<To(t, [t |-> "kack", of |-> "kept"])>>)
    [] m.t = "kack" /\ m.of = "keeping" -> R([l EXCEPT !.keepLeft = @ \ {t}], <<>>)
    [] OTHER -> R([l EXCEPT !.keptLeft = @ \ {t}], <<>>)

Receive(x, t) ==
  /\ status[x] = Up /\ inbox[t][x] # <<>>
  /\ t \in Legacy \/ ~FixGrantFirst \/ lock[t] \/ status[t] = Closed
  /\ LET m == Head(inbox[t][x])
         r == Handle(x, t, m)
         box == [inbox EXCEPT ![t][x] = Tail(@)]
     IN /\ local' = [local EXCEPT ![x] = r.l]
        /\ inbox' = PostAll(box, x, r.out)
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

Answer(x, t) ==
  LET l == local[x] IN
  /\ status[x] = Up /\ t \in l.answer
  /\ LET l1 == [l EXCEPT !.answer = @ \ {t}]
         r == IF l1.mine THEN SendHolds(l1, TRUE, FALSE) ELSE R(l1, <<>>)
     IN Step(x, [l |-> r.l, out |-> <<To(t, [t |-> "here"])>> \o r.out])
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

Open(h) ==
  LET l == local[h] IN
  /\ h \in Holders /\ status[h] = Up /\ l.booted /\ l.holding = "no" /\ exists
  /\ IF ~Crowded(l) THEN Step(h, R([l EXCEPT !.holding = "yes"], <<>>))
     ELSE LET r == Hold(l, TRUE, TRUE) IN
          IF r.out = <<>> THEN Step(h, R([r.l EXCEPT !.holding = "yes"], <<>>))
          ELSE Step(h, R(Resolve([r.l EXCEPT !.holding = "opening", !.waitLeft = l.peers]), r.out))
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

CloseFile(h) ==
  LET l == local[h] IN
  /\ status[h] = Up /\ l.holding = "yes"
  /\ Step(h, Hold([l EXCEPT !.holding = "done"], FALSE, FALSE))
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

AckTimeout(h) ==
  LET l == local[h] IN
  /\ status[h] = Up /\ l.holding = "opening"
  /\ Prompt => \A p \in l.waitLeft : status[p] = Closed
  /\ local' = [local EXCEPT ![h] = StartPrune([l EXCEPT !.holding = "yes", !.waitLeft = {}])]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

PruneWrite(x) ==
  LET l == local[x] IN
  /\ x \in Writers
  /\ status[x] = Up /\ l.booted /\ Crowded(l) /\ ~l.pruning /\ prunes < MaxPrunes
  /\ local' = [local EXCEPT ![x] = StartPrune(l)]
  /\ prunes' = prunes + 1
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes>>

PruneOne(l, t) ==
  LET l1 == Left([l EXCEPT !.peers = @ \ {t}, !.holds = @ \ {t}, !.departed = @ \cup {t},
                           !.proven = IF FixProven THEN @ ELSE @ \cup {t}], t) IN
  IF FixPruneWaits THEN Unwait(l1, t) ELSE l1

RECURSIVE PruneAll(_, _)
PruneAll(l, S) == IF S = {} THEN l
                  ELSE LET t == CHOOSE u \in S : TRUE IN PruneAll(PruneOne(l, t), S \ {t})

PruneRun(x) ==
  LET l == local[x]
      gone == ((IF FixPruneKnown THEN l.cand ELSE l.peers \cup l.holds)
                 \cap (l.peers \cup l.holds)) \ l.snap
  IN
  /\ status[x] = Up /\ l.pruning
  /\ LET p == PruneAll(l, gone) IN
     Step(x, Recount([p EXCEPT !.pruning = FALSE, !.snap = {}, !.cand = {},
                       !.stale = @ \/ gone \cap (p.waitLeft \cup p.keepLeft \cup p.keptLeft) # {}]))
  /\ wrongGone' = (wrongGone \/ \E t \in gone : status[t] = Up)
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, closes, prunes>>

Found(x, t) == lock[t]

MournQuery(x, t) ==
  LET l == local[x] IN
  /\ status[x] = Up /\ t \in l.mpend
  /\ local' = [local EXCEPT ![x] =
                 IF Found(x, t) THEN [l EXCEPT !.mpend = @ \ {t}, !.mq = @ \cup {t}]
                 ELSE IF FixFlushMourn
                   THEN HeardFrom([l EXCEPT !.mpend = @ \ {t}, !.flushes = @ \ {t}], t)
                 ELSE [l EXCEPT !.mpend = @ \ {t}]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

MournGrant(x, t) ==
  LET l == local[x] IN
  /\ status[x] = Up /\ t \in l.mq /\ status[t] = Closed
  /\ Timing => inbox[t][x] = <<>>
  /\ Step(x, Recount(Unwait(Left(HeardFrom([l EXCEPT !.mq = @ \ {t}, !.holds = @ \ {t},
                                     !.departed = @ \cup {t},
                                     !.proven = @ \cup {t},
                                     !.peers = @ \ {t}, !.flushes = @ \ {t}], t), t), t)))
  /\ UNCHANGED <<status, lock, helloTo, exists, dropped, wrongGone, closes, prunes>>

Close(t) ==
  /\ status[t] = Up /\ closes < MaxCloses
  /\ Observed => \A x \in Tabs \ {t} :
                   status[x] = Up => (inbox[t][x] = <<>> /\ t \notin local[x].mpend)
  /\ status' = [status EXCEPT ![t] = Closed]
  /\ lock' = [lock EXCEPT ![t] = FALSE]
  /\ closes' = closes + 1
  /\ inbox' = [f \in Tabs |-> [u \in Tabs |->
                 IF u = t \/ (FixGrantFirst /\ t \notin Legacy /\ f = t /\ ~lock[t]) THEN <<>>
                 ELSE inbox[f][u]]]
  /\ UNCHANGED <<helloTo, local, exists, dropped, wrongGone, prunes>>

Holding(h) == status[h] = Up /\ local[h].holding = "yes"

RmCheck(r) ==
  LET l == local[r]
      S == IF Crowded(l) THEN l.holds ELSE {}
  IN
  /\ r \in Removers /\ status[r] = Up /\ l.booted /\ l.rm = "idle" /\ exists
  /\ dropped' = (dropped \/ \E h \in Tabs \ ({r} \cup S) : Holding(h))
  /\ IF S = {} \/ ~KeepAsks
       THEN /\ exists' = FALSE
            /\ local' = [local EXCEPT ![r] = [l EXCEPT !.rm = "done"]]
            /\ UNCHANGED inbox
       ELSE /\ Step(r, R([l EXCEPT !.rm = "keeping", !.asked = S, !.keepLeft = S],
                         Asks(S, [t |-> "keeping"])))
            /\ UNCHANGED exists
  /\ UNCHANGED <<status, lock, helloTo, wrongGone, closes, prunes>>

KeepTimeout(r, s) ==
  LET l == local[r] IN
  /\ status[r] = Up /\ l.rm = "keeping" /\ s \in l.keepLeft
  /\ Prompt => status[s] = Closed
  /\ local' = [local EXCEPT ![r] = [l EXCEPT !.keepLeft = @ \ {s}]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

RmAside(r) ==
  LET l == local[r] IN
  /\ status[r] = Up /\ l.rm = "keeping" /\ l.keepLeft = {}
  /\ exists' = FALSE
  /\ Step(r, R([l EXCEPT !.rm = "kept",
                          !.keptLeft = IF FixAskGone THEN l.asked \ l.proven ELSE l.asked,
                          !.shared = Cardinality(l.asked) > 1 \/ l.holding \in {"opening", "yes"}],
                 Asks(l.asked, [t |-> "kept"])))
  /\ UNCHANGED <<status, lock, helloTo, dropped, wrongGone, closes, prunes>>

KeptTimeout(r, s) ==
  LET l == local[r] IN
  /\ status[r] = Up /\ l.rm = "kept" /\ ~l.shared /\ s \in l.keptLeft
  /\ Prompt => status[s] = Closed
  /\ local' = [local EXCEPT ![r] = [l EXCEPT !.keptLeft = @ \ {s}]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

RmDone(r) ==
  LET l == local[r] IN
  /\ status[r] = Up /\ l.rm = "kept" /\ l.keptLeft = {}
  /\ local' = [local EXCEPT ![r] = [l EXCEPT !.rm = "done"]]
  /\ UNCHANGED <<status, lock, inbox, helloTo, exists, dropped, wrongGone, closes, prunes>>

System(t) ==
  \/ LockGrant(t) \/ JoinQuery(t) \/ JoinTimer(t) \/ JoinMetAll(t) \/ JoinDone(t) \/ BootDone(t)
  \/ AckTimeout(t) \/ PruneRun(t) \/ RmAside(t) \/ RmDone(t)
  \/ \E u \in Tabs : \/ Receive(t, u) \/ Answer(t, u) \/ MournQuery(t, u) \/ MournGrant(t, u)
                    \/ KeepTimeout(t, u) \/ KeptTimeout(t, u)

Next ==
  \E t \in Tabs : System(t) \/ Boot(t) \/ Close(t) \/ Open(t) \/ CloseFile(t) \/ RmCheck(t)
                 \/ PruneWrite(t)

Fairness ==
  \A t \in Tabs :
    /\ WF_vars(LockGrant(t)) /\ WF_vars(JoinQuery(t)) /\ WF_vars(JoinTimer(t))
    /\ WF_vars(JoinMetAll(t)) /\ WF_vars(JoinDone(t)) /\ WF_vars(BootDone(t))
    /\ WF_vars(AckTimeout(t)) /\ WF_vars(PruneRun(t)) /\ WF_vars(RmAside(t)) /\ WF_vars(RmDone(t))
    /\ WF_vars(PruneWrite(t))
    /\ \A u \in Tabs : /\ WF_vars(Receive(t, u)) /\ WF_vars(Answer(t, u))
                      /\ WF_vars(MournQuery(t, u)) /\ WF_vars(MournGrant(t, u))
                      /\ WF_vars(KeepTimeout(t, u)) /\ WF_vars(KeptTimeout(t, u))

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ \A t \in Tabs : status[t] \in {"off", Up, Closed}
  /\ \A t \in Tabs : local[t].holding \in {"no", "opening", "yes", "done"}
  /\ \A t \in Tabs : local[t].rm \in {"idle", "keeping", "kept", "done"}

HeldKept == ~dropped

GoneOnlyClosed == ~wrongGone

ProvenClosed == \A x, t \in Tabs : t \in local[x].proven => status[t] = Closed

NeverProven == \A x \in Tabs : local[x].proven = {}

GoneNotWaited ==
  \A t \in Tabs : status[t] = Up =>
    /\ ~local[t].stale
    /\ (local[t].waitLeft \cup local[t].keepLeft \cup local[t].keptLeft) \cap local[t].proven = {}

Boots == \A t \in Tabs : status[t] = Up ~> (local[t].booted \/ status[t] = Closed)

KeepEnds ==
  \A t \in Tabs : local[t].rm \in {"keeping", "kept"} ~> (local[t].rm = "done" \/ status[t] = Closed)

GateOpens ==
  \A x, t \in Tabs : t \in local[x].gate ~> (t \notin local[x].gate \/ status[x] = Closed)

====
