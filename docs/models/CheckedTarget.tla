---- MODULE CheckedTarget ----
(* Calls of one kernel on the names f, v and g of a folder: w changes the file
   at f, r reads it, s renames f to g and then v to f, and o renames g to f.
   Both callers may use the file "mine" and not the file "theirs".

   Check: the guard's walk finds the file at f and its rights; at is
   PathMarks.generation before it. Claim: PathMarks.claimed publishes the
   call's names or files and notes the older claims that clash, before its
   first await, so it waits only for those; with FixAtOnce false a rename
   takes its source, waits, and then takes its target. Admit: the noted claims
   ended. Recheck: acting looks at the change counts and checks again under
   the claim (FixRecheck). Act: one storage call; with FixClaim false it
   follows the check directly. A rename is Depart (PathMarks.around marks its
   names as in flight), Move (the storage call) and Land (the names' counts
   rise, then the claim ends; with FixTouch false the claim ends first).
   Look/Verify: looking reads without a claim and uses what it read only if
   PathMarks.moved is false for the name (FixFlight: a name in flight counts as
   moved); after LOOKS tries it claims like w. Kill: the program is gone, its
   call runs on, and claimed's finally ends the claim (FixRelease). Callback:
   w's storage call is a driver's, which writes g in this kernel and answers
   after that; i waits behind s or o for w, so after half the driver's limit,
   in time the page is awake, PathMarks.after ends the wait with EBUSY (FixStuck). It looks along the
   whole chain of older claims, not only at the ones i waits for (FixChain).

   Other tabs: a rename or removal asks the tabs that hold the file between
   Check and Claim (UnlinkedKeeper.askPeers, RemoteWatch), so no turn is held
   during that wait. Here it is time between the two steps.

   Turns: names wait for names only with users: 'enforce', which is what is
   modelled; in the other modes only names and files wait for each other.
   Not modelled: a mark also says whether a name was only left (removed, or the
   source of a rename). Launcher.loadedAs asks PathMarks.replaced, which ignores
   those marks: nothing else came to the name, so what it read was the file it
   checked. The calls here ask changedSince and moved, which count every mark.

   Bounds: one kernel, one call each, two renames for s, no reboot. A target
   that becomes another path releases the claim and starts over, at most TRIES
   times; that loop, and links, are not modelled. Another tab's renames take no
   claim here and are out of scope.

   Code:
     src/fs/acting.ts acting e4f7df90
     src/fs/acting.ts looking 2d148faf
     src/fs/acting.ts steady a83f5ff0
     src/fs/unlinked.ts clash 1cbe8a95
     src/fs/unlinked.ts covers c451caea
     src/fs/unlinked.ts PathMarks.claimed aa710262
     src/fs/unlinked.ts PathMarks.after dfb6ef28
     src/fs/unlinked.ts PathMarks.around ed6fc455
     src/fs/unlinked.ts PathMarks.moved e817e42f
     src/fs/unlinked.ts PathMarks.touch f47affe1
     src/mount/connection.ts DriverConnection.stuck b8be969d
*)
EXTENDS Naturals, FiniteSets
CONSTANTS FixClaim, FixRecheck, FixAtOnce, FixTouch, FixFlight, FixRelease, FixStuck, FixChain,
          Callback
W == "w"
R == "r"
S == "s"
O == "o"
I == "i"
Actors == {W, R, S, O, I}
Files == {W, R}
Names == {"f", "v", "g"}
LOOKS == 2
VARIABLES pc, ns, gen, count, flying, held, id, older, at, got, tries, round, killed, late
vars == <<pc, ns, gen, count, flying, held, id, older, at, got, tries, round, killed, late>>
From(a) == IF a = S THEN (IF round = 1 THEN "f" ELSE "v") ELSE IF a = O THEN "g" ELSE "f"
To(a) == IF a = S THEN (IF round = 1 THEN "g" ELSE "f") ELSE IF a = O THEN "f" ELSE "g"
Wanted(a) == IF a \in Files THEN {"f"} ELSE IF a = I THEN {"g"} ELSE {From(a), To(a)}
Terminal(a) == pc[a] = "done" \/ (a = I /\ pc[I] = "idle" /\ pc[W] = "done")
Live == {id[a] : a \in {b \in Actors : held[b] # {}}}
Init == /\ pc = [a \in Actors |-> IF a = I THEN (IF Callback THEN "idle" ELSE "done")
                                 ELSE IF a \in Files THEN "check" ELSE "claim"]
        /\ ns = [n \in Names |-> IF n = "f" THEN "mine" ELSE IF n = "v" THEN "theirs" ELSE "none"]
        /\ gen = 0 /\ count = [n \in Names |-> 0] /\ flying = {}
        /\ held = [a \in Actors |-> {}] /\ id = [a \in Actors |-> 0] /\ older = [a \in Actors |-> {}]
        /\ at = [a \in Actors |-> 0] /\ got = [a \in Actors |-> "none"]
        /\ tries = 0 /\ round = 1 /\ killed = {} /\ late = {}
Goto(a, s) == pc' = [pc EXCEPT ![a] = s]
Free(a) == held' = [held EXCEPT ![a] = IF a \in killed /\ ~FixRelease THEN @ ELSE {}]
Check(a) == /\ a \in Files /\ pc[a] = "check"
            /\ at' = [at EXCEPT ![a] = gen]
            /\ Goto(a, IF ns["f"] # "mine" THEN "done"
                       ELSE IF a = R /\ tries < LOOKS THEN "look"
                       ELSE IF a = W /\ ~FixClaim THEN "act" ELSE "claim")
            /\ UNCHANGED <<ns, gen, count, flying, held, id, older, got, tries, round, killed, late>>
Look == /\ pc[R] = "look" /\ Goto(R, "verify") /\ got' = [got EXCEPT ![R] = ns["f"]]
        /\ UNCHANGED <<ns, gen, count, flying, held, id, older, at, tries, round, killed, late>>
Moved(a) == count["f"] > at[a] \/ (FixFlight /\ "f" \in flying)
Verify == /\ pc[R] = "verify"
          /\ IF Moved(R) THEN /\ Goto(R, "land") /\ tries' = tries + 1
                              /\ got' = [got EXCEPT ![R] = "none"]
             ELSE /\ Goto(R, "done") /\ UNCHANGED <<tries, got>>
          /\ UNCHANGED <<ns, gen, count, flying, held, id, older, at, round, killed, late>>
Landed == /\ pc[R] = "land" /\ "f" \notin flying /\ Goto(R, "check")
          /\ UNCHANGED <<ns, gen, count, flying, held, id, older, at, got, tries, round, killed, late>>
NextId == 1 + (CHOOSE n \in 0..6 : \A a \in Actors : id[a] <= n /\ \E b \in Actors : id[b] = n)
Claim(a) == /\ pc[a] = "claim"
            /\ LET take == IF FixAtOnce \/ a \in Files \cup {I} THEN Wanted(a) ELSE {From(a)}
                   clash == {b \in Actors \ {a} : held[b] \cap take # {} /\ ~(a \in Files /\ b \in Files)}
               IN /\ held' = [held EXCEPT ![a] = take]
                  /\ older' = [older EXCEPT ![a] = {id[b] : b \in clash}]
                  /\ id' = [id EXCEPT ![a] = NextId]
            /\ Goto(a, "wait")
            /\ UNCHANGED <<ns, gen, count, flying, at, got, tries, round, killed, late>>
Admit(a) == /\ pc[a] = "wait" /\ older[a] \cap Live = {}
            /\ IF held[a] = Wanted(a)
               THEN /\ Goto(a, IF a \in Files THEN "recheck" ELSE IF a = I THEN "release" ELSE "depart")
                    /\ UNCHANGED <<held, older>>
               ELSE /\ held' = [held EXCEPT ![a] = Wanted(a)]
                    /\ older' = [older EXCEPT ![a] = {id[b] : b \in {c \in Actors \ {a} : To(a) \in held[c]}}]
                    /\ UNCHANGED pc
            /\ UNCHANGED <<ns, gen, count, flying, id, at, got, tries, round, killed, late>>
Recheck(a) == /\ pc[a] = "recheck"
              /\ Goto(a, IF FixRecheck /\ count["f"] > at[a] /\ ns["f"] # "mine" THEN "release" ELSE "act")
              /\ UNCHANGED <<ns, gen, count, flying, held, id, older, at, got, tries, round, killed, late>>
Act(a) == /\ pc[a] = "act"
          /\ IF a = W /\ Callback THEN /\ pc' = [pc EXCEPT ![W] = "driver", ![I] = "claim"] /\ UNCHANGED got
             ELSE /\ Goto(a, "release") /\ got' = [got EXCEPT ![a] = ns["f"]]
          /\ UNCHANGED <<ns, gen, count, flying, held, id, older, at, tries, round, killed, late>>
Answer == /\ pc[W] = "driver" /\ Terminal(I) /\ Goto(W, "release") /\ got' = [got EXCEPT ![W] = ns["f"]]
          /\ UNCHANGED <<ns, gen, count, flying, held, id, older, at, tries, round, killed, late>>
Stuck == /\ FixStuck /\ pc[I] = "wait" /\ pc[W] = "driver" /\ (IF FixChain THEN older[I] \cap Live # {} ELSE id[W] \in older[I])
         /\ Goto(I, "done") /\ held' = [held EXCEPT ![I] = {}]
         /\ UNCHANGED <<ns, gen, count, flying, id, older, at, got, tries, round, killed, late>>
Release(a) == /\ pc[a] = "release" /\ Goto(a, "done") /\ Free(a)
              /\ UNCHANGED <<ns, gen, count, flying, id, older, at, got, tries, round, killed, late>>
Depart(a) == /\ pc[a] = "depart"
             /\ Goto(a, IF ns[From(a)] = "none" THEN "land" ELSE "move")
             /\ flying' = flying \cup Wanted(a)
             /\ UNCHANGED <<ns, gen, count, held, id, older, at, got, tries, round, killed, late>>
Move(a) == /\ pc[a] = "move" /\ Goto(a, "land")
           /\ ns' = [ns EXCEPT ![To(a)] = ns[From(a)], ![From(a)] = "none"]
           /\ UNCHANGED <<gen, count, flying, held, id, older, at, got, tries, round, killed, late>>
Count(names) == /\ gen' = gen + 1
                /\ count' = [n \in Names |-> IF n \in names THEN gen + 1 ELSE count[n]]
Land(a) == /\ a \notin Files /\ pc[a] = "land"
           /\ flying' = flying \ Wanted(a) /\ Free(a)
           /\ IF FixTouch THEN Count(Wanted(a)) /\ UNCHANGED late
              ELSE late' = late \cup {Wanted(a)} /\ UNCHANGED <<gen, count>>
           /\ IF a = S /\ round = 1 THEN Goto(a, "claim") /\ round' = 2 ELSE Goto(a, "done") /\ UNCHANGED round
           /\ UNCHANGED <<ns, id, older, at, got, tries, killed>>
Late == \E names \in late : /\ late' = late \ {names} /\ Count(names)
                            /\ UNCHANGED <<pc, ns, flying, held, id, older, at, got, tries, round, killed>>
Kill(a) == /\ a \in {W, O} /\ ~Terminal(a) /\ killed = {} /\ killed' = {a}
           /\ UNCHANGED <<pc, ns, gen, count, flying, held, id, older, at, got, tries, round, late>>
Step == \/ \E a \in Actors : Check(a) \/ Claim(a) \/ Admit(a) \/ Recheck(a) \/ Act(a) \/ Release(a)
                             \/ Depart(a) \/ Move(a) \/ Land(a)
        \/ Look \/ Verify \/ Landed \/ Answer \/ Stuck \/ Late
Next == Step \/ \E a \in Actors : Kill(a)
Spec == Init /\ [][Next]_vars /\ WF_vars(Step)
TypeOK == /\ DOMAIN pc = Actors /\ \A n \in Names : ns[n] \in {"mine", "theirs", "none"}
          /\ \A a \in Actors : held[a] \subseteq Names
          /\ flying \subseteq Names /\ tries \in 0..LOOKS /\ round \in 1..2
CheckedOnly == \A a \in Files : got[a] = "theirs" => a = R /\ pc[R] = "verify"
Progress == <>(\A a \in Actors : Terminal(a))
====
