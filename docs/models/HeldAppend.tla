---- MODULE HeldAppend ----
(* A held append and a pathname append while another kernel changes the held name.
   One bound open file (object 1), another object (2), two callers with one byte each.
   Capture snapshots a spelling, not an object. Join and Settle are separate awaits
   before admission. A completed move may be heard before either returns. The mover
   can stop after physical replacement but before sidecar commit: no mutex survives
   its death. The id alone then points at the wrong bytes. Grant models the namespace
   hold after the waits and the per-file end lock; neither protects those earlier waits.
   Verify compares the fresh fid and the held entry; the write uses that same handle.
   End and Store are distinct, so removing the end lock permits two writes at one offset.
   A caller can disappear at any step, releasing both locks; no descriptor is replayed.
   This abstracts an OPFS handle as a file object, not a pathname; it does not model
   a browser's handle implementation, recovery of an interrupted tree, or torn writes.

   Code:
   src/fs/opfs.ts OpfsFs.assignId 69e1465e
   src/fs/opfs.ts OpfsFs.peerOp ed18b16c
   src/fs/opfs.ts OpfsFs.peerAdmitted 23f9f7b9
   src/fs/opfs.ts OpfsFs.directoryNamespace 7de314c8
   src/fs/opfs.ts OpfsFs.append a25ab250
   src/fs/opfs.ts OpfsFs.ending e1d4737e
   src/kernel/vfs-file.ts VfsNode.append bb0a17fa
   src/kernel/vfs-file.ts heldIo fa68a1e2
   src/realm/sync-fs-dispatch.ts appended 14b165ce
   src/realm/live-vfs-fs.ts appendThrough cd1a63b5
*)
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS FixBound, FixWitness, FixFallback, FixEnd
D == "fd"
P == "path"
Callers == {D, P}
Objects == {1, 2}
VARIABLES pc, name, object, row, mover, told, target, pos, bytes, wrote
vars == <<pc, name, object, row, mover, told, target, pos, bytes, wrote>>
Init == /\ pc = [i \in Callers |-> "ready"] /\ name = [i \in Callers |-> "old"]
        /\ object = 1 /\ row = 1 /\ mover = "ready" /\ told = FALSE
        /\ target = [i \in Callers |-> 0] /\ pos = [i \in Callers |-> 0]
        /\ bytes = [o \in Objects |-> <<>>] /\ wrote = {}
NextPC(i,s) == pc' = [pc EXCEPT ![i] = s]
Holds(i) == pc[i] \in {"verify", "end", "store"}
Move == /\ mover = "ready" /\ ~Holds(D)
        /\ object' = 2 /\ mover' = "physical"
        /\ UNCHANGED <<pc,name,row,told,target,pos,bytes,wrote>>
Commit == /\ mover = "physical" /\ row' = 2 /\ mover' = "done"
          /\ UNCHANGED <<pc,name,object,told,target,pos,bytes,wrote>>
LostMover == /\ mover = "physical" /\ mover' = "lost"
             /\ UNCHANGED <<pc,name,object,row,told,target,pos,bytes,wrote>>
Notice == /\ mover = "done" /\ ~told /\ told' = TRUE
          /\ UNCHANGED <<pc,name,object,row,mover,target,pos,bytes,wrote>>
Capture(i) == /\ pc[i] = "ready" /\ NextPC(i,"join")
              /\ name' = [name EXCEPT ![i] = IF i=D /\ told THEN "moved" ELSE "old"]
              /\ UNCHANGED <<object,row,mover,told,target,pos,bytes,wrote>>
Wait(i,b,a) == /\ pc[i] = b /\ NextPC(i,a)
               /\ UNCHANGED <<name,object,row,mover,told,target,pos,bytes,wrote>>
Located(i) == IF name[i] = "moved" THEN 1 ELSE object
Grant(i) == /\ pc[i] = "grant" /\ (i # D \/ mover # "physical")
            /\ (~FixEnd \/ ~\E j \in Callers: Holds(j) /\ target[j] = Located(i))
            /\ target' = [target EXCEPT ![i] = Located(i)] /\ NextPC(i,"verify")
            /\ UNCHANGED <<name,object,row,mover,told,pos,bytes,wrote>>
Valid(i) == i=P \/ ~FixBound \/
            ((name[i] = "moved" \/ row = 1) /\ (~FixWitness \/ target[i] = 1))
Verify(i) == /\ pc[i] = "verify"
             /\ NextPC(i, IF Valid(i) \/ ~FixFallback THEN "end" ELSE "failed")
             /\ UNCHANGED <<name,object,row,mover,told,target,pos,bytes,wrote>>
End(i) == /\ pc[i] = "end" /\ pos' = [pos EXCEPT ![i] = Len(bytes[target[i]]) + 1]
          /\ NextPC(i,"store") /\ UNCHANGED <<name,object,row,mover,told,target,bytes,wrote>>
Store(i) == /\ pc[i] = "store" /\ NextPC(i,"returned") /\ wrote' = wrote \cup {i}
            /\ bytes' = [bytes EXCEPT ![target[i]] = IF pos[i] > Len(@) THEN Append(@, i)
                                                      ELSE [@ EXCEPT ![pos[i]] = i]]
            /\ UNCHANGED <<name,object,row,mover,told,target,pos>>
Close(i) == /\ pc[i] \notin {"closed", "returned", "failed"} /\ NextPC(i,"closed")
            /\ UNCHANGED <<name,object,row,mover,told,target,pos,bytes,wrote>>
Next == Move \/ Commit \/ LostMover \/ Notice \/ \E i \in Callers:
        Capture(i) \/ Wait(i,"join","settle") \/ Wait(i,"settle","grant") \/ Grant(i)
        \/ Verify(i) \/ End(i) \/ Store(i) \/ Close(i)
Spec == Init /\ [][Next]_vars
TypeOK == /\ object \in Objects /\ row \in Objects /\ wrote \subseteq Callers
          /\ \A o \in Objects: Len(bytes[o]) <= 2
OnlyOpenFile == \A n \in 1..Len(bytes[2]): bytes[2][n] # D
AllBytes == Len(bytes[1]) + Len(bytes[2]) = Cardinality(wrote)
====
