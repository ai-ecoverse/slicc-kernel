---- MODULE HeldOpen ----
(* A relative spawn open of x under a held directory, one rm of x in the same
   kernel, and a peer's rm elsewhere or recursive rm of the directory followed
   by mkdir/write at its old name. Both changes may hold shared together. The
   directory fd originally referred to Held; the old pathname is not its id.

   Register: PathMarks.claimed, for metadata and for names, publishes the
   claim, then notes the older ones that clash before its first await. Older
   is the one possible local predecessor. FixAdmission is the whole-namespace mark; without it
   the held directory is not under the child's name, so neither waits.
   Admit: the older operation returned. Gate: UnlinkedKeeper.wrap's pin sets
   replacing[target]. The peer is in a different kernel and has no such gate
   here. Request/Grant: OpfsFs.directoryNamespace, FIFO Web Locks with an
   exclusive open and compatible shared changes. FixNamespace keeps the lock
   from validation through fd installation (#2402); without it only the open
   skips the lock. Validate: spawnOpen's current/stat under the lock recheck
   the directory's identity (FixIdentity, #2356); before the held operand the
   action just opened the constructed path. Install: openNamed's lookups wait
   for UnlinkedKeeper.settled before binding the file, or return ENOENT.
   The peer's removal can send a detached notice; a late notice cannot make
   the directory live again: OpenDirectory.stat also checks the lookup's id.
   Remove/Unlock are the effective removeEntry and Web Lock callback return.
   Ungate drops the local replacement; Finish frees the PathMarks registration.
   For a same-name rename onto a create open's target, the local wait is the
   onEntry chain in keepingOpen instead of replacing[target]; it too ends
   before the rename's claim ends. Recreate and
   Write are separate operations; neither needs the directory Web Lock. Close
   discards that tab's local state, queued requests and grants, not its files.

   Bounds: two tabs, one preselected held-directory operand, one change per
   tab, no reboot. Initially the fd and pathname agree. Operations and lock
   grants that stay enabled eventually run; storage and ordinary metadata
   calls finish. We model removal, not a copy rename or its journal, mounts,
   FIFO rendezvous, or peer membership/ack timing. The progress property is
   termination or tab closure, not a wall-clock deadline. An installed file
   must not come from the replacement directory.

   Code:
     src/fs/unlinked.ts clash 1cbe8a95
     src/fs/unlinked.ts covers c451caea
     src/fs/unlinked.ts PathMarks.claimed aa710262
     src/fs/unlinked.ts PathMarks.after dfb6ef28
     src/fs/unlinked.ts UnlinkedKeeper.wrap e9b54ea8
     src/fs/unlinked.ts UnlinkedKeeper.pin 78f2f6ff
     src/fs/unlinked.ts UnlinkedKeeper.settled f59dda6f
     src/launcher.ts Launcher.heldFor 1c1e7ec1
     src/fs/opfs.ts OpfsFs.withoutDirectoryChanges f3ea016b
     src/fs/opfs.ts OpfsFs.directoryChange dd0d524b
     src/fs/opfs.ts OpfsFs.directoryNamespace f772e7f7
     src/kernel/vfs-file.ts keepingOpen 3e931489
     src/kernel/vfs-file.ts VfsNodes.onEntry 69eb1f5b
     src/kernel/open-directory.ts OpenDirectory.stat 9c4385fc
     src/kernel/process.ts WasmProcess.spawnOpen bb11467b
*)
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS FixAdmission, FixNamespace, FixIdentity
O == "open"
L == "local"
P == "peer"
Actors == {O, L, P}
Other(a) == IF a = O THEN L ELSE O
VARIABLES pc, older, gate, queue, owners, dir, file, result, touchesDir
vars == <<pc, older, gate, queue, owners, dir, file, result, touchesDir>>
Init == /\ pc = [a \in Actors |-> IF a = P THEN "ask" ELSE "new"]
        /\ older = {} /\ gate = FALSE /\ queue = <<>> /\ owners = {}
        /\ dir = "held" /\ file = "original" /\ result = "none" /\ touchesDir \in BOOLEAN
At(a, s) == pc' = [pc EXCEPT ![a] = s]
Terminal(a) == pc[a] \in {"done", "closed"}
Register(a) == /\ a \in {L,O} /\ pc[a] = "new" /\ At(a, "admit")
               /\ older' = IF FixAdmission /\ ~Terminal(Other(a)) /\ pc[Other(a)] # "new"
                           THEN older \cup {a} ELSE older
               /\ UNCHANGED <<gate, queue, owners, dir, file, result>>
Admit(a) == /\ pc[a] = "admit" /\ (a \notin older \/ Terminal(Other(a)))
            /\ At(a, IF a = L THEN "gate" ELSE "ask")
            /\ UNCHANGED <<older, gate, queue, owners, dir, file, result>>
Gate == /\ pc[L] = "gate" /\ At(L, "ask") /\ gate' = TRUE
        /\ UNCHANGED <<older, queue, owners, dir, file, result>>
Request(a) == /\ pc[a] = "ask"
              /\ IF a = O /\ ~FixNamespace THEN /\ At(a, "check") /\ UNCHANGED queue
                 ELSE /\ At(a, "queued") /\ queue' = Append(queue, a)
              /\ UNCHANGED <<older, gate, owners, dir, file, result>>
Grant(a) == /\ queue # <<>> /\ Head(queue) = a
            /\ IF a = O THEN owners = {} ELSE O \notin owners
            /\ queue' = Tail(queue) /\ owners' = owners \cup {a}
            /\ At(a, IF a = O THEN "check" ELSE "remove")
            /\ UNCHANGED <<older, gate, dir, file, result>>
Validate == /\ pc[O] = "check"
            /\ IF FixIdentity /\ dir # "held" THEN /\ At(O, "unlock") /\ result' = "ENOENT"
               ELSE /\ At(O, "install") /\ UNCHANGED result
            /\ UNCHANGED <<older, gate, queue, owners, dir, file>>
Install == /\ pc[O] = "install" /\ ~gate /\ At(O, "unlock")
           /\ result' = IF file = "absent" THEN "ENOENT" ELSE file
           /\ UNCHANGED <<older, gate, queue, owners, dir, file>>
Remove(a) == /\ a \in {L,P} /\ pc[a] = "remove" /\ At(a, "unlock")
             /\ dir' = IF a = P /\ touchesDir THEN "absent" ELSE dir
             /\ file' = IF a = L \/ touchesDir THEN "absent" ELSE file
             /\ UNCHANGED <<older, gate, queue, owners, result>>
Unlock(a) == /\ pc[a] = "unlock" /\ At(a, IF a = L THEN "ungate" ELSE "finish")
             /\ owners' = owners \ {a}
             /\ UNCHANGED <<older, gate, queue, dir, file, result>>
Ungate == /\ pc[L] = "ungate" /\ At(L, "finish") /\ gate' = FALSE
          /\ UNCHANGED <<older, queue, owners, dir, file, result>>
Finish(a) == /\ pc[a] = "finish" /\ At(a, IF a = P /\ touchesDir THEN "mkdir" ELSE "done")
             /\ UNCHANGED <<older, gate, queue, owners, dir, file, result>>
Recreate == /\ pc[P] = "mkdir" /\ At(P, "write") /\ dir' = "new"
            /\ UNCHANGED <<older, gate, queue, owners, file, result>>
Write == /\ pc[P] = "write" /\ At(P, "done") /\ file' = "replacement"
         /\ UNCHANGED <<older, gate, queue, owners, dir, result>>
Close(tab) == /\ \E a \in tab : ~Terminal(a)
              /\ pc' = [a \in Actors |-> IF a \in tab THEN "closed" ELSE pc[a]]
              /\ owners' = owners \ tab /\ queue' = SelectSeq(queue, LAMBDA a : a \notin tab)
              /\ gate' = IF L \in tab THEN FALSE ELSE gate
              /\ UNCHANGED <<older, dir, file, result>>
Run == \/ \E a \in Actors : Register(a) \/ Admit(a) \/ Request(a) \/ Grant(a) \/ Remove(a)
                             \/ Unlock(a) \/ Finish(a)
       \/ Gate \/ Validate \/ Install \/ Ungate \/ Recreate \/ Write
Step == Run /\ UNCHANGED touchesDir
Next == Step \/ ((Close({L,O}) \/ Close({P})) /\ UNCHANGED touchesDir)
Spec == Init /\ [][Next]_vars /\ WF_vars(Step)
TypeOK == /\ DOMAIN pc = Actors
          /\ \A a \in Actors : pc[a] \in {"new","admit","gate","ask","queued","check","install",
                                          "remove","unlock","ungate","finish","mkdir","write","done","closed"}
          /\ touchesDir \in BOOLEAN /\ older \subseteq {L,O} /\ gate \in BOOLEAN /\ owners \subseteq Actors
          /\ Len(queue) <= 3 /\ \A i \in 1..Len(queue) : queue[i] \in Actors
          /\ dir \in {"held", "absent", "new"} /\ file \in {"original", "absent", "replacement"}
          /\ result \in {"none", "ENOENT", "original", "replacement"}
HeldIdentity == result # "replacement"
Progress == <>(\A a \in Actors : Terminal(a))
====
