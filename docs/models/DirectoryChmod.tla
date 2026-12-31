---- MODULE DirectoryChmod ----
(* fd_chmod on a directory descriptor while another kernel frontend renames the directory away
   and makes its name again, or a writer outside the kernel moves or replaces it (#2726).

   Directory O was opened at P. Its metadata entry at P has ino 1 and the old mode. The
   descriptor is the kernel's OpenDirectory: the path its tracker last saw (tracked), the ino it
   opened (1) and, on a root with directory object ids, the directory object itself.

   Peer: another kernel frontend on the same root and metadata renames P to Q in three steps, as
   OpfsFs.moveTo does: PeerHand gives Q an entry with P's mode and no ino (handRights), PeerPlace moves the directory (place, a native move), PeerMeta moves its
   metadata (meta.move: Q's entry is dropped, P's entry is carried to Q, P is left vacated with a
   fresh ino). PeerHeard is this kernel's tracker hearing the rename; it may never happen.
   PeerMake makes a directory R at P; prepareCreation reuses the vacated ino, so R's ino is 2.
   Outside (Outside): while fd_chmod runs, a page or service worker moves O to Q and puts X at P
   through the OPFS API, writing no metadata, so X inherits P's entry. A move like that after
   fd_chmod answered leaves O's metadata behind whatever fd_chmod did, so it is left out.

   Identity route (Objects FALSE: Chrome OPFS, and every preopen): WasmProcess.directoryMetadata
   checks the identity at the tracked path (Check: OpenDirectory.stat, a stat whose ino is the
   entry's) and then writes the mode at that path (Write: identifiedChmod, chmodIdentified). With
   FixCas the write compares the entry's ino inside the same metadata transaction and is ENOENT
   when it differs; the kernel retries when its tracker meanwhile followed the directory.

   Object route (Objects TRUE: memory root, SQLite root): boundChmod hands the directory object
   and the path its tracker saw when fd_chmod began (named) to chmodBound, which finds where the
   object is now (Resolve: root.resolve) and then makes one batch of metadata writes. The batch
   is one transaction on SQLite and IndexedDB, and one update after another on MemoryMeta
   (sidecar's updateMany); the model takes the second, which allows every interleaving of the
   first. Carry: with FixCarry, while the entry at named, a path other than the resolved one,
   still has the opened ino, is not vacated and has nothing there, it is given the mode: a
   peer's rename that has placed the directory but not yet moved its metadata then carries the
   new mode instead of overwriting it. Bind: with FixHere the write at the resolved path checks,
   in the same step, that the object is still there (directoryIdAt) and retries otherwise.

   NoForeign: no write gives the mode to an entry that describes a directory other than O.
   Landed: once fd_chmod answered ok and no rename is half done, O's mode is the new one.

   Configurations: DirectoryChmod (object route, peer and outside writer) and
   DirectoryChmodIdentity (identity route, peer only) hold. Broken: BrokenCas, BrokenHere and
   BrokenCarry drop one guard each; BrokenOutside is the identity route with a writer outside
   the kernel, the window #2726 keeps open; BrokenReachObject and BrokenReachIdentity show an
   ok answer is reachable on each route.

   Bounds: one descriptor, one fd_chmod with two attempts, one peer rename and re-creation, one
   outside move and replacement. Removal is left out: a kernel removal detaches the descriptor
   (changeDetached) and one outside answers ENOENT on both routes. The DAC check (heldChmodMode)
   is left out; modes are old and new. When either route is ENOENT and the tracker has meanwhile
   followed the directory, the kernel tries again at the new name; the object route has no such
   step here, since its ENOENT means the object is gone.
   Mounts are left out: MountFs.chmodMounted looks the path up and compares what is there with
   the opened directory (Check): inode and directoryKey must both be the same. After a new
   grant the keys say nothing, and the inode alone decides (without one it is ENOTSUP).
   A preopen is known by its ino and key alone: identifiedChmod compares both with the stat of
   Check, and chmodMounted goes on from that stat.
   It sends the identity it has just looked up with the setattr, and the driver compares that
   with the directory at the path and sets the mode in one step (ESTALE otherwise, and the
   kernel checks again), which is the identity route's Write with FixCas. ino stands
   for both here. A host that reuses an inode for a new directory is told apart by the key, but
   not after a new grant, which is outside this model. A driver without
   checkedChmod still gets the mode by path after the kernel's check, which is Write without
   FixCas: another directory that takes the name in between is changed (BrokenCas).

   Code (compared with this model; `npm run models -- --stamp DirectoryChmod` after comparing
   again):
     src/kernel/process.ts WasmProcess.directoryMetadata 5960f68f
     src/kernel/process.ts WasmProcess.identifiedChmod 20f2569c
     src/kernel/process.ts WasmProcess.boundChmod cdb37069
     src/kernel/open-directory.ts OpenDirectory.stat 9c4385fc
     src/fs/opfs.ts OpfsFs.chmodIdentified 199864b8
     src/fs/opfs.ts OpfsFs.chmodBound 981e0b2a
     src/fs/opfs.ts OpfsFs.carried f0692f4a
     src/fs/opfs.ts OpfsFs.handRights f3e23d23
     src/fs/opfs.ts OpfsFs.moveTo d0aa207d
     src/fs/opfs.ts OpfsFs.prepareCreation d23f17ac
     src/fs/opfs.ts sidecar 58ef653b
     src/fs/meta.ts MemoryMeta.move 6a5a7bb6
*)
EXTENDS Naturals

CONSTANTS Objects, Outside, FixCas, FixHere, FixCarry

Paths == {"P", "Q"}
None == "none"
Entry(i, m) == [here |-> TRUE, ino |-> i, mode |-> m, vacated |-> FALSE]
Vacated(i) == [here |-> TRUE, ino |-> i, mode |-> "old", vacated |-> TRUE]
Absent == [here |-> FALSE, ino |-> 0, mode |-> "old", vacated |-> FALSE]

VARIABLES phys, meta, tracked, named, pc, at, tries, res, wrote, peer, outside

vars == <<phys, meta, tracked, named, pc, at, tries, res, wrote, peer, outside>>

Init == /\ phys = [p \in Paths |-> IF p = "P" THEN "O" ELSE None]
        /\ meta = [p \in Paths |-> IF p = "P" THEN Entry(1, "old") ELSE Absent]
        /\ tracked = "P"
        /\ named = "P"
        /\ pc = "idle"
        /\ at = None
        /\ tries = 0
        /\ res = None
        /\ wrote = {}
        /\ peer = "start"
        /\ outside = "start"

Ino(p) == meta[p].ino
Where(o) == IF \E p \in Paths : phys[p] = o THEN CHOOSE p \in Paths : phys[p] = o ELSE None
ModeOf(o) == IF Where(o) = None THEN "old" ELSE meta[Where(o)].mode
Changed(p) == IF meta[p].here THEN [meta[p] EXCEPT !.mode = "new"] ELSE Entry(0, "new")

Answer(r) == /\ pc' = "done"
             /\ res' = r
             /\ UNCHANGED <<at, tries>>

Again == IF tries < 1 THEN /\ pc' = "idle" /\ tries' = tries + 1 /\ UNCHANGED <<at, res>>
         ELSE Answer("eagain")

PeerHand == /\ peer = "start" /\ phys["P"] = "O" /\ phys["Q"] = None
            /\ meta' = [meta EXCEPT !["Q"] = Entry(0, meta["P"].mode)]
            /\ peer' = "handed"
            /\ UNCHANGED <<phys, tracked, named, pc, at, tries, res, wrote, outside>>

PeerPlace == /\ peer = "handed" /\ phys["P"] = "O" /\ phys["Q"] = None
             /\ phys' = [phys EXCEPT !["P"] = None, !["Q"] = "O"]
             /\ peer' = "placed"
             /\ UNCHANGED <<meta, tracked, named, pc, at, tries, res, wrote, outside>>

PeerMeta == /\ peer = "placed"
            /\ meta' = [meta EXCEPT !["Q"] = meta["P"], !["P"] = Vacated(2)]
            /\ peer' = "moved"
            /\ UNCHANGED <<phys, tracked, named, pc, at, tries, res, wrote, outside>>

PeerHeard == /\ peer \in {"moved", "made"} /\ tracked = "P"
             /\ tracked' = "Q"
             /\ UNCHANGED <<named, phys, meta, pc, at, tries, res, wrote, peer, outside>>

PeerMake == /\ peer = "moved" /\ phys["P"] = None
            /\ phys' = [phys EXCEPT !["P"] = "R"]
            /\ meta' = [meta EXCEPT !["P"] = Entry(Ino("P"), "old")]
            /\ peer' = "made"
            /\ UNCHANGED <<tracked, named, pc, at, tries, res, wrote, outside>>

OutsideMove == /\ Outside /\ outside = "start" /\ peer = "start" /\ pc # "done"
               /\ phys["P"] = "O" /\ phys["Q"] = None
               /\ phys' = [phys EXCEPT !["P"] = None, !["Q"] = "O"]
               /\ outside' = "moved"
               /\ UNCHANGED <<meta, tracked, named, pc, at, tries, res, wrote, peer>>

OutsideMake == /\ outside = "moved" /\ phys["P"] = None
               /\ phys' = [phys EXCEPT !["P"] = "X"]
               /\ outside' = "made"
               /\ UNCHANGED <<meta, tracked, named, pc, at, tries, res, wrote, peer>>

Check == /\ ~Objects /\ pc = "idle"
         /\ IF phys[tracked] # None /\ Ino(tracked) = 1
              THEN /\ pc' = "checked" /\ at' = tracked /\ UNCHANGED <<tries, res>>
              ELSE Answer("enoent")
         /\ UNCHANGED <<phys, meta, tracked, named, wrote, peer, outside>>

Write == /\ pc = "checked"
         /\ IF phys[at] = None \/ (FixCas /\ Ino(at) # 1)
              THEN /\ IF tracked # at THEN Again ELSE Answer("enoent")
                   /\ UNCHANGED <<meta, wrote>>
              ELSE /\ meta' = [meta EXCEPT ![at] = Changed(at)]
                   /\ wrote' = wrote \cup {phys[at]}
                   /\ Answer("ok")
         /\ UNCHANGED <<phys, tracked, named, peer, outside>>

Resolve == /\ Objects /\ pc = "idle"
           /\ named' = IF tries = 0 THEN tracked ELSE named
           /\ IF Where("O") = None
                THEN Answer("enoent")
                ELSE /\ pc' = "resolved" /\ at' = Where("O") /\ UNCHANGED <<tries, res>>
           /\ UNCHANGED <<phys, meta, tracked, wrote, peer, outside>>

Carries(p) == /\ FixCarry /\ p # at /\ phys[p] = None
              /\ meta[p].here /\ ~meta[p].vacated /\ meta[p].ino = 1

Carry == /\ pc = "resolved"
         /\ pc' = "carried"
         /\ IF Carries(named)
              THEN /\ meta' = [meta EXCEPT ![named] = Changed(named)]
                   /\ wrote' = wrote \cup {phys[named]}
              ELSE UNCHANGED <<meta, wrote>>
         /\ UNCHANGED <<phys, tracked, named, at, tries, res, peer, outside>>

Bind == /\ pc = "carried"
        /\ IF FixHere /\ phys[at] # "O"
             THEN /\ Again
                  /\ UNCHANGED <<meta, wrote>>
             ELSE /\ meta' = [meta EXCEPT ![at] = Changed(at)]
                  /\ wrote' = wrote \cup {phys[at]}
                  /\ Answer("ok")
        /\ UNCHANGED <<phys, tracked, named, peer, outside>>

Next == \/ PeerHand \/ PeerPlace \/ PeerMeta \/ PeerHeard \/ PeerMake \/ OutsideMove \/ OutsideMake
        \/ Check \/ Write \/ Resolve \/ Carry \/ Bind

Spec == Init /\ [][Next]_vars

TypeOK == /\ pc \in {"idle", "checked", "resolved", "carried", "done"}
          /\ res \in {None, "ok", "enoent", "eagain"}
          /\ tracked \in Paths
          /\ named \in Paths
          /\ wrote \subseteq {"O", "R", "X", None}

NoForeign == wrote \subseteq {"O", None}

Landed == (pc = "done" /\ res = "ok" /\ peer # "placed") => ModeOf("O") = "new"

NeverChanged == ~(pc = "done" /\ res = "ok")
====
