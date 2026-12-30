---- MODULE ChangeRing ----
(* The change ring a kernel shares with its process workers, and the caches in those workers
   that trust it: FileChanges (the kernel's side) and ChangeView (each worker's side) in
   src/fs/changes.ts over one SharedArrayBuffer, RangedFile in src/fs/ranged.ts over Pages in
   src/fs/pages.ts, and a WASI program's whole-file buffer, FileBuffer in
   src/process/wasi/wasi-files.ts. An Emscripten program's ranged file is the same RangedFile
   (rangedFileOf in src/realm/live-vfs-fs.ts). The kernel worker and two process workers are
   separate actors; they share the SAB truly in parallel, so every load and store of a ring word
   is a step of its own, and a kernel step runs between two of a worker's loads.

   The file has two cells. With Split each is a page of its own (the file is a page and a byte
   long, or two pages); without it both are in one page. A cell holds the number of the write
   that put it there (0 before any), and a cell past the end reads as 0, as Pages.read does.
   The ring has R slots and its counter wraps at M, as GEN wraps at 2^32 (signed, as Int32Array
   keeps it); it starts at Start, a few steps before the wrap, with each slot holding the last
   change it would have held, of another file.

   The kernel worker, one task at a time, each a JavaScript task that no other kernel task
   interleaves with:
     KWriteBack     a worker's write-back (RangedFile.flush, Pages.plan): with FixExact (#2592)
                    the cells the worker wrote, as Pages.mark keeps each dirty page's extents and
                    Pages.runs writes only those; without it, as before, every dirty page, whole.
                    Without FixCut it first cuts the file to the worker's pending shrink and
                    afterwards sets its size to the worker's length when that is past every cell
                    it wrote, as the write-back did before #2693
     KCut           a worker's truncate with FixCut (#2693): the truncate of the file, then
                    its publish, KAdd .. KTag
     KThrough       a worker's crowded write-through (FileBuffer.pwrite while another tab holds
                    the file): heldIo's pwrite or the watched file system's, then
     KAdd .. KTag   FileChanges.publish of the path: the Atomics.add of GEN, then the slot's
                    three stores (tag 0, hash, tag g). KTag also returns the call to its worker.
     KHear          a notice from the other tab reaches Launcher.remoteChanged: OpfsFs has
                    dropped its own reads of the path first (HeldEnd), then FileChanges.flush
                    (GEN += R + 1), then rewritten's publish of the path. A notice arrives in
                    any order, late, or never.
     KOther         a publish of another file, by any process
     KGrant         a record lock granted while another kernel shares the lock table (recordLock
                    in src/kernel/host-ops.ts): with FixGrant (#949), grantedAcross's
                    locks.fresh() (FileChanges.flush) and settle, then the reply `true`, on which
                    the worker rereads (GReread: FileBuffer.reread, RangedFile.reread)
   A worker reads what storage holds when the kernel serves its stat, pread or readFile, as one
   step: the kernel's own short-lived reads are HeldEnd's (OpfsFs.glance), which drops them
   before the ring hears of a change, and keeps no read that a notice overtook.

   Each worker, one call at a time:
     Open, OSeen, OStat       WasiFds.freshBuffer (and rangedFileOf, the kernel's `created`):
                              the ring position (ChangeView.now), then the stat that gives the
                              size; without FixSeenFirst (#668 review) the other way round
     CGen .. CTag2            ChangeView.changedSince: the load of GEN, then for each entry the
                              slot's tag, hash and tag again. With FixWrap (#668 review) the
                              distance is taken modulo 2^32 (`>>> 0`); without it, a negative
                              distance after the wrap reads as no change
     Read, RFresh, RFetch     RangedFile.read (FileBuffer.pread): fresh(), which keeps the new
                              position and on a change rereads (RangedFile.reread: unless the
                              file has unwritten changes, the stat and Pages.refresh, which drops
                              the clean pages), then the pread of a missing page (Pages.missing).
                              The file may have been cut since its size was read, so the pread may
                              bring fewer bytes than were asked for. With FixShort (Pages.ended)
                              the file then ends there for this worker, up to what it wrote
                              itself; without it, the page holds zeros up to the old size (Hole)
                              If the kernel answers that the file isn't the one that was
                              looked at (#3133), it rereads as on a change and asks again, so
                              RFetch is then a later one; ReplacedRead has what that decides.
     LSeen, LRead             FileBuffer.load for a whole-file buffer: the check, and when the
                              buffer was dropped or never loaded, the position, then readFile
     Write, WFresh, WWrite    RangedFile.write from a descriptor open for reading: fresh(), then
                              the pread of a page the write doesn't cover (Pages.partial), then
                              Pages.write. The cell is dirty until a Flush, and so its page.
     Flush                    RangedFile.flush: at close, fsync, an unlock, WRITEBACK bytes, or
                              before any call into the kernel (WasiHost's flushEarly)
     Through, TSend, TFresh   FileBuffer.pwrite while another tab holds the file (Crowded),
                              after exact() wrote back, or past the end while the root isn't
                              known to have room, after a Flush: the pwrite, then
                              FileBuffer.wrote:
                              RangedFile.wrote (Pages.landed, fresh()), or for a whole-file
                              buffer the check, keeping its bytes only if nothing changed. With
                              FixThrough (767398ae) the check is after the pwrite; without it,
                              as in bcbf5b5f, it is before, and the position taken after
     LockReq, GReread, Unlock fcntl_lock (slicc-lock.ts): written back first, the grant, the
                              reread; an unlock writes back first
     Truncate                 RangedFile.truncate (ftruncate, an O_TRUNC open): with FixCut the
                              file's truncate (KCut), and when it returns Pages.truncate, which
                              drops the cells past the size and stores the size; without it
                              only Pages.truncate, which keeps the cut pending when it is below
                              what is stored, for the next write-back
   The other tab: PeerWrite writes storage and posts a notice; with Lockers it writes only under
   the lock (PeerLock, PeerUnlock), as a locked read-modify-write does.

   Promises:
     Fresh   a read in a worker never returns a cell older than a write that returned before the
             read started: a worker's write-back or write-through once its call returned, the
             other tab's write once its notice has been heard, and under a lock across kernels
             what the other tab wrote before it released the lock. A worker's own unwritten
             bytes are excluded, and so is a write that a cut took away since (Gone, Live).
     NoZeros a read never returns zeros in place of cells that a cut took away before the pread:
             it ends where the file ends. Zeros below a write past the end are the program's own
     Kept    no write that returned is undone in storage by a write-back over it, nor by a
             cut, unless a truncate that returned or took effect after the write made it (Gone)

   Assumptions and bounds: every tab runs the current protocol. The kernel answers a stat or
   read with storage as it is (HeldEnd covers the kernel's own reads). Reads, Writes and
   Throughs bound each worker's calls, PeerWrites the other tab's writes and Others the other
   files' publishes; M is large enough that GEN never laps a worker's position, as 2^32 changes
   between two of a worker's looks never happen. Left out: the names (an alias through a symlink
   or hard link, watchedChange's viaAlias and viaLink, and renames: the MOVES ring with
   renamed and movedSince has the same layout as this one), a write-only descriptor's pending
   run, a write-back that fails partway (Pages.restore), the kernel's own file nodes (VfsNode)
   and the stat caches that ChangeView.foreign switches. The workers of one WASI process's
   threads are workers here too.

   Open, each a Broken configuration:
     FixDirty   proposed, FALSE everywhere (#2591): fresh() would reread on a change also while
                the file has unwritten pages (Pages.refresh keeping them). On main
                RangedFile.reread returns early then, so a worker with one dirty page keeps
                another worker's change out of every clean page and the size, and has moved its
                position past it (since #949).
   Without FixExact a write-back writes whole pages, so the bytes of a dirty page that the worker
   never wrote go back as it last read them, over another worker's write: ChangeRingBrokenPage,
   both cells in one page. Must-hold configurations assume Eager (a worker writes back its
   unwritten pages before its next call that reads or writes the file) and FixExact; with Split
   a page is one cell and FixExact changes nothing, so ChangeRingPage and ChangeRingPagePeer
   keep both cells in one page. Must-hold configurations keep FixCut. In ChangeRingCut one worker
   shrinks and grows the file while the other tab writes and another worker writes and reads,
   and it holds; without FixCut, ChangeRingBrokenCut's write-back cuts the other tab's write
   that came after the truncate had returned (#2693). ChangeRingShort is the same with both cells
   in one page. Without FixShort, a worker that opened the file before the cut and reads after it
   gets zeros: ChangeRingBrokenShort.

   Code (compared with this model; `npm run models -- --stamp ChangeRing` after comparing again):
     src/fs/changes.ts FileChanges.publish 3b7d8314
     src/fs/changes.ts FileChanges.flush a7a0a6e6
     src/fs/changes.ts ChangeView.now a2a97d19
     src/fs/changes.ts ChangeView.changedSince ac6d7bcd
     src/fs/ranged.ts watchedChange 8de247ff
     src/fs/ranged.ts RangedFile.constructor d7b40f0c
     src/fs/ranged.ts RangedFile.fresh 34a7c0fa
     src/fs/ranged.ts RangedFile.reread 239d848e
     src/fs/ranged.ts RangedFile.wrote 63996b2c
     src/fs/ranged.ts RangedFile.fetch b6d3020b
     src/fs/ranged.ts RangedFile.read 94560ed6
     src/fs/ranged.ts RangedFile.write aa2514c2
     src/fs/ranged.ts RangedFile.truncate 43040cb7
     src/fs/ranged.ts RangedFile.flush 91ec5fa5
     src/fs/pages.ts Pages.missing 3c558f06
     src/fs/pages.ts Pages.partial 702ebbe8
     src/fs/pages.ts Pages.fill dcbc779c
     src/fs/pages.ts Pages.ended 87323e9e
     src/fs/pages.ts Pages.dirtyEnd a6768215
     src/fs/pages.ts Pages.write cadf2f89
     src/fs/pages.ts Pages.truncate b2961e53
     src/fs/pages.ts Pages.mark 99086692
     src/fs/pages.ts Pages.plan 30f982e5
     src/fs/pages.ts Pages.runs 2fbdf107
     src/fs/pages.ts Pages.flushed aff6c9b0
     src/fs/pages.ts Pages.landed e2226521
     src/fs/pages.ts Pages.refresh 9565164a
     src/process/wasi/wasi-files.ts FileBuffer.load 5e0f7e36
     src/process/wasi/wasi-files.ts FileBuffer.wrote 9893116b
     src/process/wasi/wasi-files.ts FileBuffer.pwrite 411eb881
     src/process/wasi/wasi-files.ts FileBuffer.through ac6d4b6f
     src/process/wasi/wasi-files.ts FileBuffer.reread b3d3eb75
     src/process/wasi/wasi-files.ts FileBuffer.flush 0721b9f2
     src/process/wasi/wasi-fds.ts WasiFds.freshBuffer 561ba600
     src/process/wasi/slicc-lock.ts lockImports 67dfdd69
     src/realm/live-vfs-fs.ts rangedFileOf 1917eed3
     src/realm/sync-fs-dispatch.ts created f3d6a76b
     src/kernel/host-ops.ts recordLock 46934039
     src/kernel/host-ops.ts grantedAcross 7c067f97
     src/kernel/lock-service.ts LockService.fresh 1dcdcea1
     src/launcher.ts Launcher.remoteChanged 4bdbde79
     src/launcher.ts Launcher.rewritten 503b252d
*)
EXTENDS Integers, FiniteSets

CONSTANTS Procs, Whole, Split, FixExact, Eager, Size, M, R, Start,
          Readers, Reads, Writes, Throughs, Others, PeerWrites, Lockers, Crowded, Throughers,
          Cutters, Cuts,
          FixWrap, FixSeenFirst, FixThrough, FixGrant, FixDirty, FixCut, FixShort

None == "none"
NoCut == 3
Absent == -2
Hole == -3
Mine == -1
Cells == {1, 2}
PageOf == [c \in Cells |-> IF Split THEN c ELSE 1]
CellsOf(x) == {c \in Cells : PageOf[c] = x}
First(x) == CHOOSE c \in CellsOf(x) : \A d \in CellsOf(x) : c <= d
Max(S) == CHOOSE m \in S : \A n \in S : n <= m
Min(S) == CHOOSE m \in S : \A n \in S : m <= n
H == M \div 2
W(x) == ((x + H) % M) - H
Slot(g) == g % R
Slots == 0..(R - 1)
Dist(now, was) == IF FixWrap THEN (now - was) % M ELSE now - was
Ranged(p) == p \notin Whole

VARIABLES gen, tag, hash,
          store, len, seq, retd, heard, peerSeq, notices, pw, owner, lockFloor, others, gone,
          kpc, ktask, kg,
          pc, seen, fc, op, stale, req, n

ring == <<gen, tag, hash>>
world == <<store, len, seq, retd, heard, peerSeq, notices, pw, owner, lockFloor, others, gone>>
kernel == <<kpc, ktask, kg>>
vars == <<ring, world, kernel, pc, seen, fc, op, stale, req, n>>

Blank == [cell |-> 0, now |-> 0, i |-> 0, hit |-> FALSE, res |-> FALSE, cont |-> None,
          before |-> FALSE, s |-> 0, floor |-> 0]
NoCache == [cache |-> [c \in Cells |-> Absent], dirty |-> {}, len |-> 0, stored |-> 0,
             shrink |-> NoCut]
NoReq == [k |-> None]

InitSlot(i) == Max({g \in 1..Start : g % R = i})

Init ==
  /\ gen = Start
  /\ tag = [i \in Slots |-> InitSlot(i)]
  /\ hash = [i \in Slots |-> "O"]
  /\ store = [c \in Cells |-> 0]
  /\ len = Size
  /\ seq = 0
  /\ retd = [c \in Cells |-> 0]
  /\ heard = [c \in Cells |-> 0]
  /\ peerSeq = [c \in Cells |-> 0]
  /\ notices = {}
  /\ pw = 0
  /\ owner = None
  /\ lockFloor = [c \in Cells |-> 0]
  /\ others = 0
  /\ gone = [c \in Cells |-> 0]
  /\ kpc = "idle"
  /\ ktask = NoReq
  /\ kg = 0
  /\ pc = [p \in Procs |-> "closed"]
  /\ seen = [p \in Procs |-> 0]
  /\ fc = [p \in Procs |-> NoCache]
  /\ op = [p \in Procs |-> Blank]
  /\ stale = [p \in Procs |-> {}]
  /\ req = [p \in Procs |-> NoReq]
  /\ n = [p \in Procs |-> [reads |-> 0, writes |-> 0, throughs |-> 0, cuts |-> 0,
                           locked |-> FALSE]]

Live(c, s) == IF s <= gone[c] THEN 0 ELSE s

Floor(p, c) == Max({Live(c, retd[c]), Live(c, heard[c])} \cup
                   (IF owner = p THEN {Live(c, lockFloor[c])} ELSE {}))

Cached(f, x) == \E c \in CellsOf(x) : f.cache[c] # Absent
DirtyPage(f, x) == \E c \in CellsOf(x) : c \in f.dirty
HasData(f) == \E c \in Cells : f.cache[c] # Absent
Value(f, c) == IF c > f.len \/ f.cache[c] = Absent THEN 0 ELSE f.cache[c]
Pending(f) == f.shrink # NoCut \/ f.len # f.stored

\* RangedFile.reread: `this.changed` (unwritten pages, a pending cut or size) returns early; else
\* the stat, and Pages.refresh drops the clean pages
Refresh(f) ==
  [f EXCEPT !.cache = [c \in Cells |-> IF DirtyPage(f, PageOf[c]) THEN @[c] ELSE Absent],
                 !.stored = len,
                 !.len = IF f.len # f.stored THEN Max({f.len, len}) ELSE len]

Reread(f) == IF f.dirty # {} \/ Pending(f) THEN f ELSE Refresh(f)

Fresh1(f) == IF FixDirty THEN Refresh(f) ELSE Reread(f)

Drop(f) == [f EXCEPT !.cache = [c \in Cells |-> Absent]]

Zeroed(s, size) == [c \in Cells |-> IF c > size THEN 0 ELSE s[c]]

\* Pages.truncate: the cells past the size go; with applied (FixCut) the file has the size, else
\* a cut below what is stored stays pending
Truncated(f, size, applied) ==
  [f EXCEPT !.cache = [c \in Cells |-> IF c > size THEN Absent ELSE @[c]],
            !.dirty = {c \in @ : c <= size},
            !.len = size,
            !.stored = IF applied \/ size < @ THEN size ELSE @,
            !.shrink = IF ~applied /\ size < f.stored THEN Min({@, size}) ELSE @]

Ready(p) == pc[p] = "idle" /\ (~Eager \/ fc[p].dirty = {})

Done(p) == pc' = [pc EXCEPT ![p] = "idle"] /\ op' = [op EXCEPT ![p] = Blank]

Check(p, next) ==
  /\ pc' = [pc EXCEPT ![p] = "c_gen"]
  /\ op' = [op EXCEPT ![p].cont = next]

Num(v) == IF v = Hole THEN 0 ELSE v

Got(p, v) ==
  LET old == /\ v # Mine /\ Num(v) < op[p].floor
             /\ ~(Num(v) = 0 /\ op[p].floor <= gone[op[p].cell])
  IN stale' = [stale EXCEPT ![p] = @ \cup (IF old THEN {"old"} ELSE {})
                                     \cup (IF v = Hole THEN {"zeros"} ELSE {})]

Back(p, res) ==
  /\ pc' = [pc EXCEPT ![p] = op[p].cont]

(* ---------------------------------------------------------------- ChangeView.changedSince *)

CGen(p) ==
  /\ pc[p] = "c_gen"
  /\ LET d == Dist(gen, seen[p]) IN
       IF d <= 0 \/ d > R
       THEN /\ op' = [op EXCEPT ![p].now = gen, ![p].res = d > R]
            /\ pc' = [pc EXCEPT ![p] = op[p].cont]
       ELSE /\ op' = [op EXCEPT ![p].now = gen, ![p].i = 1]
            /\ pc' = [pc EXCEPT ![p] = "c_tag1"]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, req, n>>

At(p) == W(seen[p] + op[p].i)

CTag1(p) ==
  /\ pc[p] = "c_tag1"
  /\ IF tag[Slot(At(p))] # At(p)
     THEN /\ op' = [op EXCEPT ![p].res = TRUE]
          /\ pc' = [pc EXCEPT ![p] = op[p].cont]
     ELSE /\ pc' = [pc EXCEPT ![p] = "c_hash"]
          /\ UNCHANGED op
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, req, n>>

CHash(p) ==
  /\ pc[p] = "c_hash"
  /\ op' = [op EXCEPT ![p].hit = hash[Slot(At(p))] = "F"]
  /\ pc' = [pc EXCEPT ![p] = "c_tag2"]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, req, n>>

CTag2(p) ==
  /\ pc[p] = "c_tag2"
  /\ IF tag[Slot(At(p))] # At(p) \/ op[p].hit
     THEN /\ op' = [op EXCEPT ![p].res = TRUE, ![p].hit = FALSE]
          /\ pc' = [pc EXCEPT ![p] = op[p].cont]
     ELSE IF op[p].i = Dist(op[p].now, seen[p])
     THEN /\ op' = [op EXCEPT ![p].res = FALSE]
          /\ pc' = [pc EXCEPT ![p] = op[p].cont]
     ELSE /\ op' = [op EXCEPT ![p].i = @ + 1]
          /\ pc' = [pc EXCEPT ![p] = "c_tag1"]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, req, n>>

(* ---------------------------------------------------------------- open *)

Open(p) ==
  /\ pc[p] = "closed"
  /\ pc' = [pc EXCEPT ![p] = IF FixSeenFirst THEN "o_seen" ELSE "o_stat"]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, op, stale, req, n>>

OSeen(p) ==
  /\ pc[p] = "o_seen"
  /\ seen' = [seen EXCEPT ![p] = gen]
  /\ pc' = [pc EXCEPT ![p] = IF FixSeenFirst THEN "o_stat" ELSE "idle"]
  /\ UNCHANGED <<ring, world, kernel, fc, op, stale, req, n>>

OStat(p) ==
  /\ pc[p] = "o_stat"
  /\ fc' = [fc EXCEPT ![p].len = len, ![p].stored = len]
  /\ pc' = [pc EXCEPT ![p] = IF FixSeenFirst THEN "idle" ELSE "o_seen"]
  /\ UNCHANGED <<ring, world, kernel, seen, op, stale, req, n>>

(* ---------------------------------------------------------------- reads *)

Read(p, c) ==
  /\ Ready(p) /\ p \in Readers /\ n[p].reads < Reads
  /\ n' = [n EXCEPT ![p].reads = @ + 1]
  /\ IF Ranged(p) \/ HasData(fc[p])
     THEN /\ pc' = [pc EXCEPT ![p] = "c_gen"]
          /\ op' = [op EXCEPT ![p] = [Blank EXCEPT !.cell = c, !.floor = Floor(p, c),
                                                   !.cont = "r_fresh"]]
     ELSE /\ pc' = [pc EXCEPT ![p] = IF FixSeenFirst THEN "l_seen" ELSE "l_read"]
          /\ op' = [op EXCEPT ![p] = [Blank EXCEPT !.cell = c, !.floor = Floor(p, c)]]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, req>>

RFresh(p) ==
  /\ pc[p] = "r_fresh"
  /\ seen' = [seen EXCEPT ![p] = op[p].now]
  /\ IF Ranged(p)
     THEN /\ fc' = [fc EXCEPT ![p] = IF op[p].res THEN Fresh1(@) ELSE @]
          /\ pc' = [pc EXCEPT ![p] = "r_fetch"]
          /\ UNCHANGED <<op, stale>>
     ELSE IF op[p].res
     THEN /\ fc' = [fc EXCEPT ![p] = Drop(@)]
          /\ pc' = [pc EXCEPT ![p] = IF FixSeenFirst THEN "l_seen" ELSE "l_read"]
          /\ UNCHANGED <<op, stale>>
     ELSE /\ Got(p, Value(fc[p], op[p].cell))
          /\ Done(p)
          /\ UNCHANGED fc
  /\ UNCHANGED <<ring, world, kernel, req, n>>

Snap(f, x) ==
  [c \in Cells |-> IF PageOf[c] = x
                   THEN IF c <= f.stored /\ c <= len THEN store[c] ELSE Hole
                   ELSE f.cache[c]]

\* Pages.ended: storage has no more than size cells
Ended(f, size) ==
  [f EXCEPT !.cache = [c \in Cells |-> IF First(PageOf[c]) > size /\ ~DirtyPage(f, PageOf[c])
                                       THEN Absent ELSE @[c]],
            !.stored = size,
            !.len = IF f.len = f.stored THEN Max({size} \cup f.dirty) ELSE @]

\* RangedFile.fetch: the pread of page x, which may bring fewer cells than were asked for
Fetched(f, x) ==
  LET g == [f EXCEPT !.cache = Snap(f, x)]
      short == \E c \in CellsOf(x) : c <= f.stored /\ c > len
  IN IF FixShort /\ short THEN Ended(g, Max({First(x) - 1, len})) ELSE g

RFetch(p) ==
  /\ pc[p] = "r_fetch"
  /\ LET f == fc[p]
         c == op[p].cell
         x == PageOf[c]
         fetch == ~Cached(f, x) /\ First(x) <= f.stored /\ First(x) <= f.len
         g == IF fetch THEN Fetched(f, x) ELSE f
     IN /\ fc' = [fc EXCEPT ![p] = g]
        /\ Got(p, Value(g, c))
  /\ Done(p)
  /\ UNCHANGED <<ring, world, kernel, seen, req, n>>

LSeen(p) ==
  /\ pc[p] = "l_seen"
  /\ seen' = [seen EXCEPT ![p] = gen]
  /\ IF FixSeenFirst
     THEN pc' = [pc EXCEPT ![p] = "l_read"] /\ UNCHANGED <<op, stale>>
     ELSE Got(p, Value(fc[p], op[p].cell)) /\ Done(p)
  /\ UNCHANGED <<ring, world, kernel, fc, req, n>>

LRead(p) ==
  /\ pc[p] = "l_read"
  /\ LET g == [fc[p] EXCEPT !.cache = [c \in Cells |-> IF c <= len THEN store[c] ELSE 0],
                            !.len = len, !.stored = len]
     IN /\ fc' = [fc EXCEPT ![p] = g]
        /\ IF FixSeenFirst
           THEN Got(p, Value(g, op[p].cell)) /\ Done(p)
           ELSE pc' = [pc EXCEPT ![p] = "l_seen"] /\ UNCHANGED <<op, stale>>
  /\ UNCHANGED <<ring, world, kernel, seen, req, n>>

(* ---------------------------------------------------------------- buffered writes *)

Write(p, c) ==
  /\ Ready(p) /\ Ranged(p) /\ n[p].writes < Writes
  /\ n' = [n EXCEPT ![p].writes = @ + 1]
  /\ pc' = [pc EXCEPT ![p] = "c_gen"]
  /\ op' = [op EXCEPT ![p] = [Blank EXCEPT !.cell = c, !.cont = "w_fresh"]]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, req>>

WFresh(p) ==
  /\ pc[p] = "w_fresh"
  /\ seen' = [seen EXCEPT ![p] = op[p].now]
  /\ fc' = [fc EXCEPT ![p] = IF op[p].res THEN Fresh1(@) ELSE @]
  /\ pc' = [pc EXCEPT ![p] = "w_write"]
  /\ UNCHANGED <<ring, world, kernel, op, stale, req, n>>

WWrite(p) ==
  /\ pc[p] = "w_write"
  /\ LET f == fc[p]
         c == op[p].cell
         x == PageOf[c]
         fetch == ~Cached(f, x) /\ CellsOf(x) # {c} /\ First(x) <= f.stored
         g == IF fetch THEN Fetched(f, x) ELSE f
         base == IF Cached(g, x) THEN g.cache
                 ELSE [d \in Cells |-> IF PageOf[d] = x THEN 0 ELSE g.cache[d]]
         gap == [d \in Cells |-> IF base[d] = Hole /\ d < c /\ c > g.len THEN 0 ELSE base[d]]
     IN fc' = [fc EXCEPT ![p] = [g EXCEPT !.cache = [gap EXCEPT ![c] = Mine],
                                          !.dirty = @ \cup {c},
                                          !.len = Max({@, c})]]
  /\ Done(p)
  /\ UNCHANGED <<ring, world, kernel, seen, stale, req, n>>

Flush(p) ==
  /\ pc[p] = "idle" /\ (fc[p].dirty # {} \/ (~FixCut /\ Pending(fc[p])))
  /\ req' = [req EXCEPT ![p] = [k |-> "wb"]]
  /\ pc' = [pc EXCEPT ![p] = "wait"]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, op, stale, n>>

Truncate(p, size) ==
  /\ Ready(p) /\ Ranged(p) /\ p \in Cutters /\ n[p].cuts < Cuts
  /\ n' = [n EXCEPT ![p].cuts = @ + 1]
  /\ IF FixCut
     THEN /\ req' = [req EXCEPT ![p] = [k |-> "cut", size |-> size]]
          /\ pc' = [pc EXCEPT ![p] = "wait"]
          /\ UNCHANGED <<fc, gone>>
     ELSE /\ fc' = [fc EXCEPT ![p] = Truncated(@, size, FALSE)]
          /\ gone' = [c \in Cells |-> IF c > size THEN seq ELSE gone[c]]
          /\ UNCHANGED <<req, pc>>
  /\ UNCHANGED <<ring, store, len, seq, retd, heard, peerSeq, notices, pw, owner, lockFloor,
                 others, kernel, seen, op, stale>>

(* ---------------------------------------------------------------- crowded write-through *)

Through(p, c) ==
  /\ Ready(p) /\ Crowded /\ p \in Throughers /\ fc[p].dirty = {} /\ n[p].throughs < Throughs
  /\ n' = [n EXCEPT ![p].throughs = @ + 1]
  /\ IF FixThrough
     THEN /\ req' = [req EXCEPT ![p] = [k |-> "thr", c |-> c]]
          /\ pc' = [pc EXCEPT ![p] = "wait"]
          /\ op' = [op EXCEPT ![p] = [Blank EXCEPT !.cell = c]]
     ELSE /\ pc' = [pc EXCEPT ![p] = "c_gen"]
          /\ op' = [op EXCEPT ![p] = [Blank EXCEPT !.cell = c, !.cont = "t_send"]]
          /\ UNCHANGED req
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale>>

TSend(p) ==
  /\ pc[p] = "t_send"
  /\ op' = [op EXCEPT ![p].before = op[p].res]
  /\ req' = [req EXCEPT ![p] = [k |-> "thr", c |-> op[p].cell]]
  /\ pc' = [pc EXCEPT ![p] = "wait"]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, stale, n>>

TFresh(p) ==
  /\ pc[p] = "t_fresh"
  /\ LET now == IF FixThrough THEN op[p].now ELSE gen
         changed == IF FixThrough THEN op[p].res ELSE op[p].before
         c == op[p].cell
         f == fc[p]
     IN /\ seen' = [seen EXCEPT ![p] = now]
        /\ fc' = [fc EXCEPT ![p] =
                    IF Ranged(p) THEN IF changed THEN Fresh1(f) ELSE f
                    ELSE IF changed THEN Drop(f)
                    ELSE IF HasData(f)
                    THEN [f EXCEPT !.cache[c] = op[p].s, !.len = Max({@, c}),
                                   !.stored = Max({@, c})]
                    ELSE f]
  /\ Done(p)
  /\ UNCHANGED <<ring, world, kernel, stale, req, n>>

(* ---------------------------------------------------------------- locks across kernels *)

LockReq(p) ==
  /\ Ready(p) /\ p \in Lockers /\ fc[p].dirty = {} /\ ~n[p].locked
  /\ req' = [req EXCEPT ![p] = [k |-> "grant"]]
  /\ pc' = [pc EXCEPT ![p] = "wait"]
  /\ n' = [n EXCEPT ![p].locked = TRUE]
  /\ UNCHANGED <<ring, world, kernel, seen, fc, op, stale>>

GReread(p) ==
  /\ pc[p] = "g_reread"
  /\ fc' = [fc EXCEPT ![p] = IF Ranged(p) THEN Reread(@) ELSE Drop(@)]
  /\ Done(p)
  /\ UNCHANGED <<ring, world, kernel, seen, stale, req, n>>

Unlock(p) ==
  /\ Ready(p) /\ owner = p /\ fc[p].dirty = {}
  /\ owner' = None
  /\ UNCHANGED <<ring, store, len, seq, retd, heard, peerSeq, notices, pw, lockFloor, others,
                 gone, kernel, pc, seen, fc, op, stale, req, n>>

(* ---------------------------------------------------------------- the other tab *)

PeerWrite(c) ==
  /\ pw < PeerWrites
  /\ Lockers = {} \/ owner = "peer"
  /\ seq' = seq + 1
  /\ store' = [store EXCEPT ![c] = seq + 1]
  /\ len' = Max({len, c})
  /\ peerSeq' = [peerSeq EXCEPT ![c] = seq + 1]
  /\ notices' = notices \cup {<<c, seq + 1>>}
  /\ pw' = pw + 1
  /\ UNCHANGED <<ring, retd, heard, owner, lockFloor, others, gone, kernel,
                 pc, seen, fc, op, stale, req, n>>

PeerLock ==
  /\ Lockers # {} /\ owner = None /\ pw < PeerWrites
  /\ owner' = "peer"
  /\ UNCHANGED <<ring, store, len, seq, retd, heard, peerSeq, notices, pw, lockFloor, others,
                 gone, kernel, pc, seen, fc, op, stale, req, n>>

PeerUnlock ==
  /\ owner = "peer"
  /\ owner' = None
  /\ UNCHANGED <<ring, store, len, seq, retd, heard, peerSeq, notices, pw, lockFloor, others,
                 gone, kernel, pc, seen, fc, op, stale, req, n>>

(* ---------------------------------------------------------------- the kernel worker *)

KWriteBack(p) ==
  /\ kpc = "idle" /\ req[p].k = "wb"
  /\ LET f == fc[p]
         cs == {c \in Cells : (IF FixExact THEN c \in f.dirty ELSE DirtyPage(f, PageOf[c]))
                               /\ c <= f.len}
         cut == f.shrink # NoCut
         base == IF cut THEN Zeroed(store, f.shrink) ELSE store
         wrote == [c \in Cells |-> IF c \notin cs THEN base[c]
                                   ELSE IF c \in f.dirty THEN seq + 1
                                   ELSE Num(Value(f, c))]
         grown == Max({IF cut THEN f.shrink ELSE len} \cup cs)
         extend == ~FixCut /\ f.len > Max({f.stored} \cup cs)
     IN /\ store' = IF extend THEN Zeroed(wrote, f.len) ELSE wrote
        /\ len' = IF extend THEN f.len ELSE grown
  /\ seq' = seq + 1
  /\ ktask' = [k |-> "wb", p |-> p, s |-> seq + 1]
  /\ kpc' = "add"
  /\ req' = [req EXCEPT ![p] = NoReq]
  /\ UNCHANGED <<ring, retd, heard, peerSeq, notices, pw, owner, lockFloor, others, gone, kg,
                 pc, seen, fc, op, stale, n>>

KCut(p) ==
  /\ kpc = "idle" /\ req[p].k = "cut"
  /\ store' = Zeroed(store, req[p].size)
  /\ len' = req[p].size
  /\ gone' = [c \in Cells |-> IF c > req[p].size THEN seq ELSE gone[c]]
  /\ ktask' = [k |-> "cut", p |-> p, size |-> req[p].size]
  /\ kpc' = "add"
  /\ req' = [req EXCEPT ![p] = NoReq]
  /\ UNCHANGED <<ring, seq, retd, heard, peerSeq, notices, pw, owner, lockFloor, others, kg,
                 pc, seen, fc, op, stale, n>>

KThrough(p) ==
  /\ kpc = "idle" /\ req[p].k = "thr"
  /\ store' = [store EXCEPT ![req[p].c] = seq + 1]
  /\ len' = Max({len, req[p].c})
  /\ seq' = seq + 1
  /\ ktask' = [k |-> "thr", p |-> p, s |-> seq + 1]
  /\ kpc' = "add"
  /\ req' = [req EXCEPT ![p] = NoReq]
  /\ UNCHANGED <<ring, retd, heard, peerSeq, notices, pw, owner, lockFloor, others, gone, kg,
                 pc, seen, fc, op, stale, n>>

KGrant(p) ==
  /\ kpc = "idle" /\ req[p].k = "grant" /\ owner = None
  /\ owner' = p
  /\ lockFloor' = peerSeq
  /\ gen' = IF FixGrant THEN W(gen + R + 1) ELSE gen
  /\ req' = [req EXCEPT ![p] = NoReq]
  /\ IF FixGrant THEN pc' = [pc EXCEPT ![p] = "g_reread"] /\ UNCHANGED op ELSE Done(p)
  /\ UNCHANGED <<tag, hash, store, len, seq, retd, heard, peerSeq, notices, pw, others, gone,
                 kernel, seen, fc, stale, n>>

KHear(m) ==
  /\ kpc = "idle" /\ m \in notices
  /\ notices' = notices \ {m}
  /\ gen' = W(gen + R + 1)
  /\ ktask' = [k |-> "hear", c |-> m[1], s |-> m[2]]
  /\ kpc' = "add"
  /\ UNCHANGED <<tag, hash, store, len, seq, retd, heard, peerSeq, pw, owner, lockFloor, others,
                 gone, kg, pc, seen, fc, op, stale, req, n>>

KOther ==
  /\ kpc = "idle" /\ others < Others
  /\ others' = others + 1
  /\ ktask' = [k |-> "other"]
  /\ kpc' = "add"
  /\ UNCHANGED <<ring, store, len, seq, retd, heard, peerSeq, notices, pw, owner, lockFloor,
                 gone, kg, pc, seen, fc, op, stale, req, n>>

KAdd ==
  /\ kpc = "add"
  /\ kg' = W(gen + 1)
  /\ gen' = W(gen + 1)
  /\ kpc' = "tag0"
  /\ UNCHANGED <<tag, hash, world, ktask, pc, seen, fc, op, stale, req, n>>

KTag0 ==
  /\ kpc = "tag0"
  /\ tag' = [tag EXCEPT ![Slot(kg)] = 0]
  /\ kpc' = "hash"
  /\ UNCHANGED <<gen, hash, world, ktask, kg, pc, seen, fc, op, stale, req, n>>

KHash ==
  /\ kpc = "hash"
  /\ hash' = [hash EXCEPT ![Slot(kg)] = IF ktask.k = "other" THEN "O" ELSE "F"]
  /\ kpc' = "tag"
  /\ UNCHANGED <<gen, tag, world, ktask, kg, pc, seen, fc, op, stale, req, n>>

Landed(f, c) ==
  LET x == PageOf[c] IN
  [f EXCEPT !.cache = IF DirtyPage(f, x) THEN @
                      ELSE [d \in Cells |-> IF PageOf[d] = x THEN Absent ELSE @[d]],
            !.len = Max({@, c}), !.stored = Max({@, c})]

KTag ==
  /\ kpc = "tag"
  /\ tag' = [tag EXCEPT ![Slot(kg)] = kg]
  /\ kpc' = "idle"
  /\ ktask' = NoReq
  /\ CASE ktask.k = "wb" ->
            LET p == ktask.p
                f == fc[p]
            IN
            /\ retd' = [c \in Cells |-> IF c \in f.dirty THEN ktask.s ELSE retd[c]]
            /\ fc' = [fc EXCEPT ![p] =
                        [f EXCEPT !.cache = [c \in Cells |->
                                               IF c \in f.dirty THEN ktask.s ELSE @[c]],
                                  !.dirty = {}, !.stored = f.len, !.shrink = NoCut]]
            /\ Done(p)
            /\ UNCHANGED heard
       [] ktask.k = "cut" ->
            /\ fc' = [fc EXCEPT ![ktask.p] = Truncated(@, ktask.size, TRUE)]
            /\ Done(ktask.p)
            /\ UNCHANGED <<retd, heard>>
       [] ktask.k = "thr" ->
            LET p == ktask.p
                c == op[p].cell
            IN
            /\ retd' = [retd EXCEPT ![c] = ktask.s]
            /\ fc' = [fc EXCEPT ![p] = IF Ranged(p) THEN Landed(@, c) ELSE @]
            /\ pc' = [pc EXCEPT ![p] = IF FixThrough THEN "c_gen" ELSE "t_fresh"]
            /\ op' = [op EXCEPT ![p].s = ktask.s, ![p].cont = "t_fresh"]
            /\ UNCHANGED heard
       [] ktask.k = "hear" ->
            /\ heard' = [heard EXCEPT ![ktask.c] = Max({@, ktask.s})]
            /\ UNCHANGED <<retd, fc, pc, op>>
       [] OTHER ->
            UNCHANGED <<retd, heard, fc, pc, op>>
  /\ UNCHANGED <<gen, hash, store, len, seq, peerSeq, notices, pw, owner, lockFloor, others,
                 gone, kg, seen, stale, req, n>>

Next ==
  \/ \E p \in Procs :
       \/ Open(p) \/ OSeen(p) \/ OStat(p)
       \/ CGen(p) \/ CTag1(p) \/ CHash(p) \/ CTag2(p)
       \/ \E c \in Cells : Read(p, c) \/ Write(p, c) \/ Through(p, c)
       \/ RFresh(p) \/ RFetch(p) \/ LSeen(p) \/ LRead(p) \/ WFresh(p) \/ WWrite(p)
       \/ Flush(p) \/ TSend(p) \/ TFresh(p) \/ LockReq(p) \/ GReread(p) \/ Unlock(p)
       \/ \E size \in 0..2 : Truncate(p, size)
       \/ KWriteBack(p) \/ KThrough(p) \/ KGrant(p) \/ KCut(p)
  \/ \E c \in Cells : PeerWrite(c)
  \/ PeerLock \/ PeerUnlock
  \/ \E m \in notices : KHear(m)
  \/ KOther \/ KAdd \/ KTag0 \/ KHash \/ KTag

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ gen \in -H..(H - 1)
  /\ kpc \in {"idle", "add", "tag0", "hash", "tag"}
  /\ \A p \in Procs : fc[p].dirty \subseteq Cells

Fresh == \A p \in Procs : "old" \notin stale[p]

NoZeros == \A p \in Procs : "zeros" \notin stale[p]

Kept == \A c \in Cells : /\ (store[c] >= retd[c] \/ retd[c] <= gone[c])
                        /\ (store[c] >= peerSeq[c] \/ peerSeq[c] <= gone[c])

====
