---- MODULE BoundOpen ----
(* An open file description on the memory root and the SQLite root keeps, from its own open,
   the object that open resolved and does every later read, write, append and write-back
   through it: never by looking its name up again, never retried by name, never creating the
   name (#2449, #2675, #2676). Chrome OPFS and custom roots are not modelled: their handles
   are path locators, so they keep the lookup by name.

   Objects: a removed object refuses I/O, so the descriptor answers ESTALE. A native move and
   the keeper's hide of an unlinked held file keep the object. A copy-based move (a directory
   onto an empty one) copies each file into a made object and removes the source; the moving
   kernel hands its descriptors of the source the made object. Another kernel on the same root
   cannot, so its descriptors answer ESTALE (a limit).

   Paths P, Q and the keeper's hidden H. Objects O (opened at P), Y (at Q, for a rename onto
   P), R and S (made by creates), M (a copy) and Z (made by a write-back that creates).
   Descriptors d1 (this kernel) and, with Peer, d2 (another kernel on the same root; with Old2
   an older kernel whose descriptors keep the lookup by name). Each descriptor writes twice.

   Acts the configuration allows, each once: orm and ocreate (a page or service worker
   removes P or makes it again, writing no metadata; up to three of them), plain (the kernel
   makes P, as printf > does), excl (an exclusive create of P: it publishes the new object,
   then returns, or fails and discards it), rm (the kernel removes P; holders keep the object,
   hidden at H), rename (P to Q), onto (Q onto a vacant P), copy and peercopy (a copy move of
   P to Q by this kernel or by By).

   Variant bound is the code. The others drop one obligation each:
     base           a write resolves the name it captured, as before the change
     fid            base, but also compares the metadata's file id, which is keyed by path
     lazy           the descriptor takes its object at its first write, not at its open
     claimbind      it takes its object only when an exclusive create returns
     createOnWrite  a refused write-back falls back to the name and creates it
     noRebind       a copy move does not hand the made object over
     rebindByPath   it hands over by looking the destination name up again
     keeperByPath   the keeper hands every holder at P the object it hides

   NoForeignWrite: a write by a new descriptor lands only in its object or that object's copy.
   NoStaleWhileValid: a descriptor answers ESTALE only when no copy of its object is left.
   Broken configurations: one per weakened obligation, reachability witnesses that a write
   follows a rename, the keeper and a copy, that ESTALE follows a removal and that a peer's
   descriptor writes, and the limits: an older kernel's descriptor and a peer's copy move.

   Code (compared with this model; `npm run models -- --stamp BoundOpen` after comparing
   again):
     src/fs/opfs.ts OpfsFs.describe f4799cab
     src/fs/opfs.ts OpfsFs.boundAt 4ea613d2
     src/fs/opfs.ts OpfsFs.staled c0fa7a21
     src/fs/opfs.ts OpfsFs.boundWrite 8082770a
     src/fs/opfs.ts OpfsFs.pwrite 01d76965
     src/fs/opfs.ts OpfsFs.writeFile 8b26fbc1
     src/fs/opfs.ts OpfsFs.copyBytes 4a7c450e
     src/fs/opfs.ts OpfsFs.restamp b0c850f8
     src/fs/file-bindings.ts FileBindings.refOf d2ba913d
     src/fs/file-bindings.ts FileBindings.handOver f1fdf949
     src/realm/sync-fs-dispatch.ts registerHold 2fe6ccfe
     src/realm/sync-fs-dispatch.ts openedRef 1e29898b
     src/realm/sync-fs-dispatch.ts keptOr 0a1ce7a5
     src/kernel/vfs-file.ts VfsNodes.open fd4fc6ea
     src/kernel/vfs-file.ts VfsNodes.claimed b582cc89
     src/kernel/vfs-file.ts holdingObject 6abf22a1
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Variant, Acts, Peer, Old2, By

ASSUME Variant \in {"bound", "base", "fid", "lazy", "claimbind", "createOnWrite", "noRebind",
                    "rebindByPath", "keeperByPath"}
ASSUME Acts \subseteq {"orm", "ocreate", "plain", "excl", "rm", "rename", "onto", "copy", "peercopy"}
ASSUME By \in {"K1", "K2"}

None == "none"
Paths == {"P", "Q", "H"}
Objs == {"O", "Y", "R", "S", "M", "Z"}
Pool == [i \in 1..2 |-> IF i = 1 THEN "R" ELSE "S"]
Descs == IF Peer THEN {"d1", "d2"} ELSE {"d1"}
NewDescs == IF Old2 THEN {"d1"} ELSE Descs
Kernel(d) == IF d = "d1" THEN "K1" ELSE "K2"
Writes == 2
OutsideBudget == 3

VARIABLES ns, live, meta, D, claim, used, nfresh, succ, ev, pend, oleft
vars == <<ns, live, meta, D, claim, used, nfresh, succ, ev, pend, oleft>>

Open0 == [st |-> "closed", own |-> None, tok |-> None, tpath |-> "P", cp |-> None,
          fid |-> None, n |-> 0, bound |-> FALSE]

Init ==
  /\ ns = [p \in Paths |-> CASE p = "P" -> "O" [] p = "Q" /\ "onto" \in Acts -> "Y" [] OTHER -> None]
  /\ live = [o \in Objs |-> o = "O" \/ (o = "Y" /\ "onto" \in Acts)]
  /\ meta = [p \in Paths |-> CASE p = "P" -> "f0" [] p = "Q" /\ "onto" \in Acts -> "fY" [] OTHER -> None]
  /\ D = [d \in Descs |-> Open0]
  /\ claim = [st |-> "idle", obj |-> None]
  /\ used = {}
  /\ nfresh = 0
  /\ succ = {}
  /\ ev = {}
  /\ pend = {}
  /\ oleft = OutsideBudget

Lineage(d) == {D[d].own} \cup {c \in Objs : <<D[d].own, c>> \in succ}
LiveLineage(d) == \E o \in Lineage(d) : live[o]
Loc(o) == IF \E p \in Paths : ns[p] = o THEN CHOOSE p \in Paths : ns[p] = o ELSE None
IsOpen(d) == D[d].st \in {"open", "writing"}
UsesTok(d) ==
  /\ d \in NewDescs
  /\ Variant \notin {"base", "fid"}
  /\ (Variant = "claimbind" => D[d].bound)
Movers(o, from) == {d \in Descs : IsOpen(d) /\ IF UsesTok(d) THEN D[d].tok = o ELSE D[d].tpath = from}
Keepers(o) == IF Variant = "keeperByPath"
              THEN {d \in Descs : IsOpen(d) /\ D[d].tpath = "P"}
              ELSE Movers(o, "P")
RebindMode == CASE Variant = "noRebind" -> "none" [] Variant = "rebindByPath" -> "path" [] OTHER -> "made"
KernelMay(a) == a \in Acts /\ a \notin used
Fresh == Pool[nfresh + 1]

Wrote(o) == \E e \in ev : e[2] = "w" /\ e[3] = o

Event(d, kind, o, valid) == <<d, kind, o, Loc(o), valid, ns["P"]>>

Open(d) ==
  /\ D[d].st = "closed"
  /\ ns["P"] # None
  /\ LET o == ns["P"] IN
     D' = [D EXCEPT ![d] = [Open0 EXCEPT !.st = "open", !.own = o,
                                         !.tok = IF Variant = "lazy" THEN None ELSE o,
                                         !.fid = meta["P"]]]
  /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, ev, pend, oleft>>

Refuse(d) ==
  /\ ev' = ev \cup {Event(d, "stale", None, LiveLineage(d))}
  /\ D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1]

WriteStart(d) ==
  /\ D[d].st = "open"
  /\ D[d].n < Writes
  /\ D' = [D EXCEPT ![d].st = "writing", ![d].cp = D[d].tpath,
                    ![d].tok = IF Variant = "lazy" /\ @ = None THEN ns[D[d].tpath] ELSE @]
  /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, ev, pend, oleft>>

Landed(d, o) ==
  /\ ev' = ev \cup {Event(d, "w", o, TRUE)}
  /\ D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1]

WriteCommit(d) ==
  /\ D[d].st = "writing"
  /\ LET o == IF UsesTok(d) THEN D[d].tok ELSE ns[D[d].cp]
         fidOk == Variant # "fid" \/ d \notin NewDescs \/ meta[D[d].cp] = D[d].fid
     IN IF o # None /\ live[o] /\ fidOk
        THEN /\ Landed(d, o)
             /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, pend, oleft>>
        ELSE IF Variant = "createOnWrite" /\ d \in NewDescs /\ ns[D[d].tpath] = None /\ ~Wrote("Z")
        THEN /\ ns' = [ns EXCEPT ![D[d].tpath] = "Z"]
             /\ live' = [live EXCEPT !["Z"] = TRUE]
             /\ ev' = ev \cup {<<d, "w", "Z", D[d].tpath, TRUE, IF D[d].tpath = "P" THEN "Z" ELSE ns["P"]>>}
             /\ D' = [D EXCEPT ![d].st = "open", ![d].n = @ + 1]
             /\ UNCHANGED <<meta, claim, used, nfresh, succ, pend, oleft>>
        ELSE IF Variant = "createOnWrite" /\ d \in NewDescs /\ ns[D[d].tpath] # None
        THEN /\ Landed(d, ns[D[d].tpath])
             /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, pend, oleft>>
        ELSE /\ Refuse(d)
             /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, pend, oleft>>

Close(d) ==
  /\ D[d].st = "open"
  /\ D' = [D EXCEPT ![d].st = "done"]
  /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, ev, pend, oleft>>

ORm(p) ==
  /\ "orm" \in Acts
  /\ oleft > 0
  /\ ns[p] # None
  /\ live' = [live EXCEPT ![ns[p]] = FALSE]
  /\ ns' = [ns EXCEPT ![p] = None]
  /\ oleft' = oleft - 1
  /\ UNCHANGED <<meta, D, claim, used, nfresh, succ, ev, pend>>

OCreate(p) ==
  /\ "ocreate" \in Acts
  /\ oleft > 0
  /\ ns[p] = None
  /\ nfresh < 2
  /\ ns' = [ns EXCEPT ![p] = Fresh]
  /\ live' = [live EXCEPT ![Fresh] = TRUE]
  /\ nfresh' = nfresh + 1
  /\ oleft' = oleft - 1
  /\ UNCHANGED <<meta, D, claim, used, succ, ev, pend>>

KPlain ==
  /\ KernelMay("plain")
  /\ ns["P"] = None
  /\ nfresh < 2
  /\ ns' = [ns EXCEPT !["P"] = Fresh]
  /\ live' = [live EXCEPT ![Fresh] = TRUE]
  /\ meta' = [meta EXCEPT !["P"] = IF @ = None THEN "fp" ELSE @]
  /\ nfresh' = nfresh + 1
  /\ used' = used \cup {"plain"}
  /\ UNCHANGED <<D, claim, succ, ev, pend, oleft>>

KExclPublish ==
  /\ KernelMay("excl")
  /\ claim.st = "idle"
  /\ ns["P"] = None
  /\ nfresh < 2
  /\ ns' = [ns EXCEPT !["P"] = Fresh]
  /\ live' = [live EXCEPT ![Fresh] = TRUE]
  /\ claim' = [st |-> "published", obj |-> Fresh]
  /\ nfresh' = nfresh + 1
  /\ used' = used \cup {"excl"}
  /\ UNCHANGED <<meta, D, succ, ev, pend, oleft>>

KExclReturn ==
  /\ claim.st = "published"
  /\ claim' = [claim EXCEPT !.st = "done"]
  /\ meta' = [meta EXCEPT !["P"] = IF ns["P"] = claim.obj THEN "fx" ELSE @]
  /\ D' = [d \in Descs |-> IF Variant = "claimbind" /\ d \in NewDescs /\ IsOpen(d)
                           THEN [D[d] EXCEPT !.bound = TRUE] ELSE D[d]]
  /\ UNCHANGED <<ns, live, used, nfresh, succ, ev, pend, oleft>>

KExclFail ==
  /\ claim.st = "published"
  /\ claim' = [claim EXCEPT !.st = "failed"]
  /\ IF ns["P"] = claim.obj /\ ~Wrote(claim.obj)
     THEN /\ ns' = [ns EXCEPT !["P"] = None]
          /\ live' = [live EXCEPT ![claim.obj] = FALSE]
     ELSE UNCHANGED <<ns, live>>
  /\ UNCHANGED <<meta, D, used, nfresh, succ, ev, pend, oleft>>

NsAfter(kind, from, to) ==
  [p \in Paths |-> CASE p = from -> None
                     [] p = to -> (IF kind = "copy" THEN "M" ELSE ns[from])
                     [] OTHER -> ns[p]]
LiveAfter(kind, from) ==
  IF kind = "copy" THEN [o \in Objs |-> CASE o = "M" -> TRUE [] o = ns[from] -> FALSE [] OTHER -> live[o]]
  ELSE live
MetaAfter(from, to) == [p \in Paths |-> CASE p = from -> None [] p = to -> meta[from] [] OTHER -> meta[p]]
SuccAfter(kind, from) == IF kind = "copy" THEN succ \cup {<<ns[from], "M">>} ELSE succ
NewTok(d, kind, by, o) ==
  CASE ~UsesTok(d) -> D[d].tok
    [] kind = "copy" /\ Kernel(d) = by /\ RebindMode = "made" -> "M"
    [] kind = "hide" /\ Variant = "keeperByPath" -> o
    [] OTHER -> D[d].tok
Retarget(hs, kind, to, by, o) ==
  [d \in Descs |-> IF d \in hs THEN [D[d] EXCEPT !.tpath = to, !.tok = NewTok(d, kind, by, o)] ELSE D[d]]

Move(kind, from, to, by, hs) ==
  /\ ns' = NsAfter(kind, from, to)
  /\ live' = LiveAfter(kind, from)
  /\ meta' = MetaAfter(from, to)
  /\ succ' = SuccAfter(kind, from)
  /\ D' = Retarget(hs, kind, to, by, ns[from])
  /\ pend' = IF kind = "copy" /\ RebindMode = "path"
             THEN {d \in hs : UsesTok(d) /\ Kernel(d) = by} ELSE pend
  /\ UNCHANGED <<claim, nfresh, ev, oleft>>

KRename ==
  /\ KernelMay("rename")
  /\ ns["P"] # None /\ ns["Q"] = None
  /\ used' = used \cup {"rename"}
  /\ Move("move", "P", "Q", By, Movers(ns["P"], "P"))

KOnto ==
  /\ KernelMay("onto")
  /\ ns["Q"] # None /\ ns["P"] = None
  /\ used' = used \cup {"onto"}
  /\ Move("move", "Q", "P", By, Movers(ns["Q"], "Q"))

Copied == \E x \in Objs : <<x, "M">> \in succ

KCopy(a, by) ==
  /\ KernelMay(a)
  /\ ns["P"] # None /\ ns["Q"] = None /\ ~Copied
  /\ used' = used \cup {a}
  /\ Move("copy", "P", "Q", by, Movers(ns["P"], "P"))

KRm ==
  /\ KernelMay("rm")
  /\ ns["P"] # None /\ ns["H"] = None
  /\ used' = used \cup {"rm"}
  /\ LET o == ns["P"]
         hs == Keepers(o)
     IN IF hs = {}
        THEN /\ ns' = [ns EXCEPT !["P"] = None]
             /\ live' = [live EXCEPT ![o] = FALSE]
             /\ meta' = [meta EXCEPT !["P"] = None]
             /\ UNCHANGED <<D, claim, nfresh, succ, ev, pend, oleft>>
        ELSE Move("hide", "P", "H", By, hs)

Rebind ==
  /\ pend # {}
  /\ D' = [d \in Descs |-> IF d \in pend THEN [D[d] EXCEPT !.tok = ns[D[d].tpath]] ELSE D[d]]
  /\ pend' = {}
  /\ UNCHANGED <<ns, live, meta, claim, used, nfresh, succ, ev, oleft>>

Next ==
  \/ \E d \in Descs : Open(d) \/ WriteStart(d) \/ WriteCommit(d) \/ Close(d)
  \/ \E p \in {"P", "Q"} : ORm(p) \/ OCreate(p)
  \/ KPlain \/ KExclPublish \/ KExclReturn \/ KExclFail
  \/ KRename \/ KOnto \/ KCopy("copy", "K1") \/ KCopy("peercopy", "K2") \/ KRm
  \/ Rebind

Spec == Init /\ [][Next]_vars

NoForeignWrite == \A e \in ev : e[1] \in NewDescs /\ e[2] = "w" => e[3] \in Lineage(e[1])
NoForeignWriteAll == \A e \in ev : e[2] = "w" => e[3] \in Lineage(e[1])
NoStaleWhileValid == \A e \in ev : e[1] \in NewDescs /\ e[2] = "stale" => ~e[5]

NotReachMovedWrite == ~\E e \in ev : e[2] = "w" /\ e[3] = "O" /\ e[4] = "Q"
NotReachHiddenWrite == ~\E e \in ev : e[2] = "w" /\ e[3] = "O" /\ e[4] = "H" /\ e[6] \in {"R", "S"}
NotReachCopyWrite == ~\E e \in ev : e[2] = "w" /\ e[3] = "M"
NotReachStale == ~\E e \in ev : e[2] = "stale" /\ ~e[5]
NotReachPeerWrite == ~\E e \in ev : e[1] = "d2" /\ e[2] = "w" /\ e[3] \in Lineage("d2")
====
