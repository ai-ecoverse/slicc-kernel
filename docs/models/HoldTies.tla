---- MODULE HoldTies ----
(* Kernel tabs that all hold one file (holdFiles) and start a cooperative operation on it at the
   same moment: whole-file write-backs and renames close their own handle first (HeldFiles.pause)
   and then ask the other tabs to let go (holdAsk). A tab answers only once its own pause has
   ended, because pauses of one file queue, so without a rule each waits for the other until the
   two-second limit and both fail with EBUSY (#2756).

   Tabs 1..N. Each starts one operation: Start closes its handle and asks the others. A tab
   answers an ask once nothing of its own holds the file paused (Answer). With FixTie, a tab
   that is asking and hears an ask that ranks before its own (the lower request rank, then the
   tab, here the lower tab number) gives up its request, reopens its handle (Yield), answers in
   turn, and asks again under the same rank once that request has ended (Restart). A request that
   has all answers runs and ends (Run, Finish). Time passes only when nothing else can happen
   (Tick), so a timeout (EBUSY) is a real deadlock, not a slow tab.

   NoBusy: no operation fails with EBUSY. With CHECK_DEADLOCK, every behaviour ends with all
   operations done.

   Code (compared with this model; `npm run models -- --stamp HoldTies` after comparing again):
     src/fs/remote.ts RemoteWatch.holdRelease 0efe1301
     src/fs/remote.ts RemoteWatch.holdAsked ecd62a7c
     src/fs/remote.ts RemoteWatch.endOf 09163dcf
     src/fs/opfs.ts OpfsFs.held c27441b5
     src/fs/held-files.ts HeldFiles.pause ba2ca29a
*)
EXTENDS Naturals, FiniteSets

CONSTANTS N, FixTie

Tabs == 1..N
Cap == 1

VARIABLES st, own, pz, ans, waited, win
vars == <<st, own, pz, ans, waited, win>>

Init ==
  /\ st = [k \in Tabs |-> "idle"]
  /\ own = [k \in Tabs |-> FALSE]
  /\ pz = [k \in Tabs |-> {}]
  /\ ans = [k \in Tabs |-> {}]
  /\ waited = [k \in Tabs |-> 0]
  /\ win = [k \in Tabs |-> 0]

Others(k) == Tabs \ {k}
Asking(k) == st[k] = "asking"

CanStart(k) == st[k] \in {"idle", "yielded"} /\ ~own[k] /\ pz[k] = {}
               /\ (st[k] = "yielded" => st[win[k]] \notin {"asking", "running"})
CanAnswer(j, k) == Asking(k) /\ j # k /\ j \notin ans[k] /\ ~own[j] /\ pz[j] = {}
CanYield(k) == FixTie /\ Asking(k) /\ \E j \in Tabs : j < k /\ Asking(j)
CanRun(k) == Asking(k) /\ ans[k] = Others(k)
CanFinish(k) == st[k] = "running"

Stuck ==
  ~\E k \in Tabs :
     \/ CanStart(k) \/ CanYield(k) \/ CanRun(k) \/ CanFinish(k)
     \/ \E j \in Tabs : CanAnswer(j, k)

Cancel(k) == [j \in Tabs |-> pz[j] \ {k}]

Start(k) ==
  /\ CanStart(k)
  /\ st' = [st EXCEPT ![k] = "asking"]
  /\ own' = [own EXCEPT ![k] = TRUE]
  /\ waited' = [waited EXCEPT ![k] = 0]
  /\ UNCHANGED <<win, pz, ans>>

Answer(j, k) ==
  /\ CanAnswer(j, k)
  /\ pz' = [pz EXCEPT ![j] = @ \cup {k}]
  /\ ans' = [ans EXCEPT ![k] = @ \cup {j}]
  /\ UNCHANGED <<win, st, own, waited>>

Yield(k) ==
  /\ CanYield(k)
  /\ \E j \in Tabs : j < k /\ Asking(j) /\ win' = [win EXCEPT ![k] = j]
  /\ st' = [st EXCEPT ![k] = "yielded"]
  /\ own' = [own EXCEPT ![k] = FALSE]
  /\ pz' = Cancel(k)
  /\ ans' = [ans EXCEPT ![k] = {}]
  /\ UNCHANGED waited

Run(k) ==
  /\ CanRun(k)
  /\ st' = [st EXCEPT ![k] = "running"]
  /\ UNCHANGED <<win, own, pz, ans, waited>>

Finish(k) ==
  /\ CanFinish(k)
  /\ st' = [st EXCEPT ![k] = "done"]
  /\ own' = [own EXCEPT ![k] = FALSE]
  /\ pz' = Cancel(k)
  /\ ans' = [ans EXCEPT ![k] = {}]
  /\ UNCHANGED <<win, waited>>

Tick(k) ==
  /\ Stuck /\ Asking(k) /\ waited[k] < Cap
  /\ waited' = [waited EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<win, st, own, pz, ans>>

Timeout(k) ==
  /\ Asking(k) /\ waited[k] = Cap
  /\ st' = [st EXCEPT ![k] = "busy"]
  /\ own' = [own EXCEPT ![k] = FALSE]
  /\ pz' = Cancel(k)
  /\ ans' = [ans EXCEPT ![k] = {}]
  /\ UNCHANGED <<win, waited>>

Over == \A k \in Tabs : st[k] \in {"done", "busy"}

Next ==
  \/ \E k \in Tabs : Start(k) \/ Yield(k) \/ Run(k) \/ Finish(k) \/ Tick(k) \/ Timeout(k)
  \/ \E j, k \in Tabs : Answer(j, k)
  \/ (Over /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

NoBusy == \A k \in Tabs : st[k] # "busy"
NotReachAllDone == ~\A k \in Tabs : st[k] = "done"
NotReachYielded == \A k \in Tabs : st[k] # "yielded"
====
