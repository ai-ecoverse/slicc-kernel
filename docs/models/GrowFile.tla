---- MODULE GrowFile ----
(* posix_fallocate grows a file while other writers use it (#2814). It must never cut the file and
   never lose a byte that another writer has written.

   One file on one OPFS root, with sync access handles. The file is a sequence of cells: a record
   of a writer, or a zero. G is the process that grows it to Want cells. W is a writer in another
   kernel tab (or another process of the same tab) that writes one record once, at any offset up to
   one past the new end.

   See        G's program reads the size (the glue's FS.fstat, WASI's fd_allocate). It may be old by
              the time the rest runs.
   Lock/Free  G takes the file's append lock (OpfsFs.ending) and lets go of it. FixLock.
   Grow       OpfsFs.truncateAt with grow, Positioned.grow in accessed: one synchronous step on
              one access handle compares the size the file has now with Want (FixCompare) and
              writes a zero at the new last cell (FixWrite), which fills the gap with zeros.
              Without FixCompare it goes by the size See read. Without FixWrite it sets the size.
              Another tab's handle can write between the two calls (Compare, Extend), since the
              step is only synchronous inside one worker.
   WLock      W takes the same lock before it writes (OpfsFs.placed in pwrite) if its kernel has
              heard that another tab holds the file (Heard). G's tab holds it, since G has it open,
              and the open of a file that was there waits for the other tabs to hear. Without
              access handles W takes the lock whenever another tab is there (FixStreamLock).
              append and truncate always do (ending).
   Write      W's bytes land, in order, the ones past the end before the ones inside it
              (accessed). They are W's one cell: what G does in between, W writes over.
              Before them W waits for the readers of the file (OpfsFs.lengthening, GrowRead), who
              never wait for the append lock, so this only makes the write later.

   NoShrink: the file never gets shorter than it was. Kept: once W has written, its record stays.
   Grown: once G has grown the file, it has at least Want cells, until a whole-file write.

   A writer whose kernel hasn't heard yet takes no lock (Unheard). The file still never gets
   shorter, but Kept breaks: G's zero can land on the record (BrokenUnheard). That is a limit.

   Streams: a root without access handles (Node's memory root, or a page's main thread). There
   each writer opens a writable stream, which starts from a copy of the file, and closing it puts
   the whole copy in place of the file, with whatever another writer did since. So G and W each
   take a copy first (Copy, WCopy), and W may also be a whole-file write (whole), which starts from
   nothing and may leave the file shorter (OpfsFs.contents). The lock has to cover both steps.
   Writers of the same kernel queue per file for the same span (OpfsFs.streamed), which is the
   same as the lock here.

   Left out: a write the disk refuses, which cuts the file back to the size it had (cutBack,
   GrowRead); with access handles, a whole-file write, since a writable stream and an access handle
   exclude each other in the browser; and a rename over the name, which gives the name another
   file, which G doesn't have open.

   On WebKit (WriteAside) every writer takes the append lock, heard of or not, as with FixStreamLock.

   Bounds: one grow, one record.

   Code (compared with this model; `npm run models -- --stamp GrowFile` after comparing again):
     src/fs/opfs.ts accessed 203db6b3
     src/fs/opfs.ts positioned ab133b10
     src/fs/opfs.ts OpfsFs.contents 7785c611
     src/fs/opfs.ts OpfsFs.streamed f6265265
     src/fs/opfs.ts OpfsFs.ending cbec5e4d
     src/fs/opfs.ts OpfsFs.endingAt 9c82b1a3
     src/fs/opfs.ts OpfsFs.placed 4c346e20
     src/fs/opfs.ts OpfsFs.pwrite f7af7951
     src/fs/opfs.ts OpfsFs.truncate 1b9327b4
     src/fs/opfs.ts OpfsFs.truncateAt 4ad056dc
*)
EXTENDS Naturals, Sequences

CONSTANTS Want, FixLock, FixCompare, FixWrite, FixStreamLock, Heard, Streams

Zero == "zero"
Old == "old"
Rec == "rec"

VARIABLES file, at, whole, saw, copy, wcopy, g, w, lock, longest
vars == <<file, at, whole, saw, copy, wcopy, g, w, lock, longest>>

Pad(f, n) == [i \in 1..n |-> IF i <= Len(f) THEN f[i] ELSE Zero]
Put(f, k, r) == IF k < Len(f) THEN [f EXCEPT ![k + 1] = r] ELSE Append(Pad(f, k), r)
Cut(f, n) == [i \in 1..n |-> IF i <= Len(f) THEN f[i] ELSE Zero]
Max(a, b) == IF a > b THEN a ELSE b

Init ==
  /\ file = <<Old>>
  /\ at \in 0..(Want + 1)
  /\ whole \in IF Streams THEN BOOLEAN ELSE {FALSE}
  /\ copy = <<>>
  /\ wcopy = <<>>
  /\ saw = 0
  /\ g = "start"
  /\ w = "start"
  /\ lock = "none"
  /\ longest = 1

Landed(f) == /\ file' = f
             /\ longest' = Max(longest, Len(f))

See ==
  /\ g = "start"
  /\ saw' = Len(file)
  /\ g' = "saw"
  /\ UNCHANGED <<at, whole, copy, wcopy, file, w, lock, longest>>

Lock ==
  /\ g = "saw"
  /\ FixLock => lock = "none"
  /\ lock' = IF FixLock THEN "G" ELSE lock
  /\ g' = IF Streams THEN "locked" ELSE "ready"
  /\ UNCHANGED <<at, whole, copy, wcopy, file, saw, w, longest>>

Copy ==
  /\ g = "locked"
  /\ copy' = file
  /\ g' = "ready"
  /\ UNCHANGED <<at, whole, wcopy, file, saw, w, lock, longest>>

Compare ==
  /\ g = "ready"
  /\ LET size == IF FixCompare THEN Len(file) ELSE saw IN
     g' = IF size >= Want THEN "grown" ELSE "short"
  /\ UNCHANGED <<at, whole, copy, wcopy, file, saw, w, lock, longest>>

Extend ==
  /\ g = "short"
  /\ Landed(IF Streams THEN Cut(copy, Want)
            ELSE IF FixWrite THEN Put(file, Want - 1, Zero)
            ELSE Cut(file, Want))
  /\ g' = "grown"
  /\ UNCHANGED <<at, whole, copy, wcopy, saw, w, lock>>

Free ==
  /\ g = "grown"
  /\ lock' = IF lock = "G" THEN "none" ELSE lock
  /\ g' = "done"
  /\ UNCHANGED <<at, whole, copy, wcopy, file, saw, w, longest>>

Locks == Heard \/ (Streams /\ FixStreamLock)

WLock ==
  /\ w = "start"
  /\ Locks => lock = "none"
  /\ lock' = IF Locks THEN "W" ELSE lock
  /\ w' = IF Streams THEN "locked" ELSE "ready"
  /\ UNCHANGED <<at, whole, copy, wcopy, file, saw, g, longest>>

WCopy ==
  /\ w = "locked"
  /\ wcopy' = IF whole THEN <<>> ELSE file
  /\ w' = "ready"
  /\ UNCHANGED <<at, whole, copy, file, saw, g, lock, longest>>

Write ==
  /\ w = "ready"
  /\ IF whole
       THEN /\ file' = Put(wcopy, at, Rec)
            /\ longest' = at + 1
       ELSE Landed(Put(IF Streams THEN wcopy ELSE file, at, Rec))
  /\ w' = "wrote"
  /\ lock' = IF lock = "W" THEN "none" ELSE lock
  /\ UNCHANGED <<at, whole, copy, wcopy, saw, g>>

Done == g = "done" /\ w = "wrote" /\ UNCHANGED vars

Next == \/ See \/ Lock \/ Copy \/ Compare \/ Extend \/ Free
        \/ WLock \/ WCopy \/ Write \/ Done

Spec == Init /\ [][Next]_vars

NoShrink == Len(file) = longest
Kept == w = "wrote" => Len(file) > at /\ file[at + 1] = Rec
Grown == g = "grown" \/ (g = "done" /\ ~whole) => Len(file) >= Want
====
