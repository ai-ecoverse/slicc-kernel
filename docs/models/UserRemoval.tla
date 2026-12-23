---- MODULE UserRemoval ----
(* Removing a user stops its programs in every kernel tab on the root, deletes its crontab and
   keeps its uid from every later user, while tabs start programs, install crontabs, add users
   and may close at any step.

   R is the tab that removes the user, P another tab. Each starts up to two programs of the user
   (slots). A tab that runs one holds a shared Web Lock named after the uid (hold), and drops it
   when its last program ended.

   Steps:
     Ask(t)      the first program of the user in t asks for the shared lock.
     Grant(t)    the lock manager grants it. Requests are served in order, so one made after the
                 exclusive request waits for it.
     Check(t)    t reads the removed uids and the accounts. FixCheck: a removed uid gets no hold,
                 and the start fails.
     Start(t,s)  a program starts under a granted hold. FixLeaving: not in a tab that is stopping
                 the user's programs.
     Lock        R takes the users lock. FixMarker: it goes on only while no kernel without the
                 users marker lock (an older one, Older) lives on the root.
     StopOwn     R kills the programs it runs.
     Queue       R asks for the exclusive lock, once its own hold is gone, and starts telling.
     Tell        R tells the other tabs. A tab with a granted hold kills the programs it runs, one
                 without ignores it. FixRepeat: R tells again until the lock is granted.
     Excl        R gets the exclusive lock once no tab has the shared one. Without FixLock it goes
                 on without it.
     Work(w)     deletes the crontab, records the uid, removes the account. FixCronFirst and
                 FixRetireFirst: the account goes last.
     Crash       with Crashes, R closes: its locks and programs are gone.
     Look, Put   a root program in P installs a crontab for the user: it looks the user up, then
                 writes the table. FixSerial: both under the users lock.
     Add         P adds a user, who gets the first uid neither in use nor recorded as removed.
     OlderLeaves the older tab closes.

   The wait has a limit in the code (STOP_WAIT_MS, then EBUSY with the user kept), left out here:
   a removal that depends on it is a deadlock in this model (UserRemovalEnds, without Crashes). A
   program that ends by itself is left out too, because it would hide one.

   Stopped: once the account is gone, no tab runs a program of the user. CronGone: nor is there a
   crontab. UidFresh: the user added later doesn't get the removed uid. Ends: while
   a program of the other tab holds the removal up, R still tells that tab.

   Code (compared with this model; `npm run models -- --stamp UserRemoval` after comparing again):
     src/kernel/user-programs.ts UserPrograms.enter 15cf6d4f
     src/kernel/user-programs.ts UserPrograms.check 5f41cb0a
     src/kernel/user-programs.ts UserPrograms.keep 3711eeb2
     src/kernel/user-programs.ts UserPrograms.finish 40f89d1b
     src/kernel/user-programs.ts UserPrograms.alone 92aef576
     src/kernel/user-programs.ts UserPrograms.told b9567d79
     src/kernel/user-programs.ts UserPrograms.stop b5bc6678
     src/kernel/user-programs.ts UserPrograms.take ea271433
     src/kernel/user-programs.ts UserPrograms.noOlderKernel 73df8771
     src/users.ts UserDb.serial fa012168
     src/users.ts UserDb.drop 3079bf07
     src/users.ts UserDb.retire 74567d89
     src/users.ts UserDb.wasRemoved 81a3a955
     src/cron/crontab.ts Crontabs.request cd95629a
     src/launcher.ts Launcher.userDb c84e4e2d
     src/launcher.ts Launcher.start 0db64f56
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Older, Crashes, FixLock, FixCheck, FixLeaving, FixRepeat, FixCronFirst, FixRetireFirst,
          FixSerial, FixMarker

Tabs == {"R", "P"}
Slots == {1, 2}

VARIABLES pc, todo, hold, early, prog, leaving, told, user, cron, retired, later, ulock, inst, older
vars == <<pc, todo, hold, early, prog, leaving, told, user, cron, retired, later, ulock, inst, older>>

Init ==
  /\ pc = "idle"
  /\ todo = {"cron", "retire", "account"}
  /\ hold = [t \in Tabs |-> "none"]
  /\ early = [t \in Tabs |-> FALSE]
  /\ prog = [t \in Tabs |-> [s \in Slots |-> "new"]]
  /\ leaving = [t \in Tabs |-> FALSE]
  /\ told = 0
  /\ user = TRUE
  /\ cron = TRUE
  /\ retired = FALSE
  /\ later = "none"
  /\ ulock = "none"
  /\ inst = "idle"
  /\ older = Older

Alive(t) == t = "P" \/ pc # "crashed"
Queued == pc = "queued"
Exclusive == pc = "work"
Locked(t) == hold[t] \in {"locked", "granted"}

Ask(t) ==
  /\ Alive(t) /\ hold[t] = "none" /\ ~leaving[t]
  /\ \E s \in Slots : prog[t][s] = "new"
  /\ hold' = [hold EXCEPT ![t] = "asked"]
  /\ early' = [early EXCEPT ![t] = ~Queued /\ ~Exclusive]
  /\ UNCHANGED <<pc, todo, prog, leaving, told, user, cron, retired, later, ulock, inst, older>>

Grant(t) ==
  /\ hold[t] = "asked"
  /\ ~(FixLock /\ Exclusive)
  /\ Queued => early[t]
  /\ hold' = [hold EXCEPT ![t] = "locked"]
  /\ UNCHANGED <<pc, todo, early, prog, leaving, told, user, cron, retired, later, ulock, inst, older>>

Check(t) ==
  /\ hold[t] = "locked"
  /\ IF (FixCheck /\ retired /\ ~user) \/ leaving[t]
     THEN /\ hold' = [hold EXCEPT ![t] = "none"]
          /\ prog' = [prog EXCEPT ![t] = [s \in Slots |-> IF @[s] = "new" THEN "ended" ELSE @[s]]]
     ELSE /\ hold' = [hold EXCEPT ![t] = "granted"]
          /\ UNCHANGED prog
  /\ UNCHANGED <<pc, todo, early, leaving, told, user, cron, retired, later, ulock, inst, older>>

Start(t, s) ==
  /\ hold[t] = "granted" /\ prog[t][s] = "new"
  /\ FixLeaving => ~leaving[t]
  /\ prog' = [prog EXCEPT ![t][s] = "runs"]
  /\ UNCHANGED <<pc, todo, hold, early, leaving, told, user, cron, retired, later, ulock, inst, older>>

Killed(t) == [prog EXCEPT ![t] = [s \in Slots |-> IF @[s] = "runs" THEN "killed" ELSE @[s]]]

End(t, s) ==
  /\ prog[t][s] = "killed"
  /\ prog' = [prog EXCEPT ![t][s] = "ended"]
  /\ UNCHANGED <<pc, todo, hold, early, leaving, told, user, cron, retired, later, ulock, inst, older>>

Drop(t) ==
  /\ hold[t] = "granted"
  /\ \A s \in Slots : prog[t][s] \notin {"runs", "killed"}
  /\ hold' = [hold EXCEPT ![t] = "none"]
  /\ leaving' = [leaving EXCEPT ![t] = @ /\ t = "R"]
  /\ UNCHANGED <<pc, todo, early, prog, told, user, cron, retired, later, ulock, inst, older>>

Lock ==
  /\ pc = "idle" /\ ulock = "none"
  /\ IF FixMarker /\ older
     THEN pc' = "refused" /\ UNCHANGED ulock
     ELSE pc' = "locked" /\ ulock' = "R"
  /\ UNCHANGED <<todo, hold, early, prog, leaving, told, user, cron, retired, later, inst, older>>

StopOwn ==
  /\ pc = "locked"
  /\ pc' = "stopping"
  /\ leaving' = [leaving EXCEPT !["R"] = TRUE]
  /\ prog' = Killed("R")
  /\ UNCHANGED <<todo, hold, early, told, user, cron, retired, later, ulock, inst, older>>

Queue ==
  /\ pc = "stopping" /\ hold["R"] = "none"
  /\ pc' = "queued"
  /\ UNCHANGED <<todo, hold, early, prog, leaving, told, user, cron, retired, later, ulock, inst, older>>

CanTell == Queued /\ (FixRepeat \/ told = 0) /\ ~leaving["P"]

Tell ==
  /\ CanTell
  /\ told' = 1
  /\ IF hold["P"] = "granted"
     THEN /\ leaving' = [leaving EXCEPT !["P"] = TRUE]
          /\ prog' = Killed("P")
     ELSE UNCHANGED <<leaving, prog>>
  /\ UNCHANGED <<pc, todo, hold, early, user, cron, retired, later, ulock, inst, older>>

Excl ==
  /\ Queued
  /\ FixLock => \A t \in Tabs : ~Locked(t) /\ ~(hold[t] = "asked" /\ early[t])
  /\ pc' = "work"
  /\ UNCHANGED <<todo, hold, early, prog, leaving, told, user, cron, retired, later, ulock, inst, older>>

Work(w) ==
  /\ pc = "work" /\ w \in todo
  /\ w = "account" => /\ (FixCronFirst => "cron" \notin todo)
                      /\ (FixRetireFirst => "retire" \notin todo)
  /\ todo' = todo \ {w}
  /\ cron' = IF w = "cron" THEN FALSE ELSE cron
  /\ retired' = (retired \/ w = "retire")
  /\ user' = (user /\ w # "account")
  /\ UNCHANGED <<pc, hold, early, prog, leaving, told, later, ulock, inst, older>>

Finish ==
  /\ pc = "work" /\ todo = {}
  /\ pc' = "done"
  /\ ulock' = "none"
  /\ leaving' = [leaving EXCEPT !["R"] = FALSE]
  /\ UNCHANGED <<todo, hold, early, prog, told, user, cron, retired, later, inst, older>>

Crash ==
  /\ Crashes
  /\ pc \notin {"idle", "crashed", "done", "refused"}
  /\ pc' = "crashed"
  /\ ulock' = IF ulock = "R" THEN "none" ELSE ulock
  /\ hold' = [hold EXCEPT !["R"] = "none"]
  /\ leaving' = [leaving EXCEPT !["R"] = FALSE]
  /\ prog' = [prog EXCEPT !["R"] = [s \in Slots |-> "ended"]]
  /\ UNCHANGED <<todo, early, told, user, cron, retired, later, inst, older>>

Look ==
  /\ inst = "idle" /\ user
  /\ FixSerial => ulock = "none"
  /\ inst' = "looked"
  /\ ulock' = IF FixSerial THEN "P" ELSE ulock
  /\ UNCHANGED <<pc, todo, hold, early, prog, leaving, told, user, cron, retired, later, older>>

Put ==
  /\ inst = "looked"
  /\ inst' = "put"
  /\ cron' = TRUE
  /\ ulock' = IF FixSerial THEN "none" ELSE ulock
  /\ UNCHANGED <<pc, todo, hold, early, prog, leaving, told, user, retired, later, older>>

Add ==
  /\ ~user /\ later = "none" /\ ulock = "none"
  /\ later' = IF retired THEN "fresh" ELSE "same"
  /\ UNCHANGED <<pc, todo, hold, early, prog, leaving, told, user, cron, retired, ulock, inst, older>>

OlderLeaves ==
  /\ older /\ older' = FALSE
  /\ UNCHANGED <<pc, todo, hold, early, prog, leaving, told, user, cron, retired, later, ulock, inst>>

Next ==
  \/ \E t \in Tabs : Ask(t) \/ Grant(t) \/ Check(t) \/ Drop(t)
  \/ \E t \in Tabs, s \in Slots : Start(t, s) \/ End(t, s)
  \/ Lock \/ StopOwn \/ Queue \/ Excl \/ Finish \/ Crash
  \/ (Tell /\ (told = 0 \/ hold["P"] = "granted"))
  \/ \E w \in {"cron", "retire", "account"} : Work(w)
  \/ Look \/ Put \/ Add \/ OlderLeaves
  \/ (pc \in {"done", "crashed", "refused"} /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

Stopped == ~user => ~older /\ \A t \in Tabs, s \in Slots : prog[t][s] \notin {"runs", "killed"}
CronGone == ~user => ~cron
UidFresh == later # "same"
Ends == (Queued /\ \E s \in Slots : prog["P"][s] = "runs") => CanTell

NotReachPeerKilled == ~(pc = "done" /\ prog["P"][1] = "ended" /\ prog["P"][2] = "new" /\ told = 1)
NotReachLateStart == ~(pc = "done" /\ hold["P"] = "locked")
NotReachAdded == ~(later = "fresh" /\ pc = "crashed")
NotReachPut == ~(inst = "put" /\ pc = "done")
====
