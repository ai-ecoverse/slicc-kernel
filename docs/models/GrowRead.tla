---- MODULE GrowRead ----
(* A tab reads a file while another tab writes past its end. It must find the previous bytes or the
   finished write, never the zeros in between (#1520), and a write that doesn't fit must leave the
   file as it was.

   One file on one OPFS root, with sync access handles. The file is a sequence of cells: old bytes,
   a record of the writer, or a zero. W is the writing tab, which writes a record of Size cells
   twice, at any offset up to the end the file has then. R is the reading tab, which reads the file
   any number of times. The disk has room for a file of `room` cells.

   Open     W has an access handle on the file and compares the size the file has now with the end
            of its write (store in OpfsFs.positionedAt). A write that doesn't pass the end goes to
            Body at once, without a lock: it leaves no zeros.
   WLock    A write past the end takes the file's grow lock alone (OpfsFs.lengthening, exclusive).
            FixWriter. It does so only if another tab shares the root as far as W's kernel knows
            (Heard).
   Last     accessed: the last byte first, which fills the gap with zeros, or which the disk
            refuses, and then the file is as it was. FixLast; without it the write starts with
            its first byte.
   Body     accessed: writeAll of the whole record, a cell at a time, since the browser serves
            another tab's read at any moment of it.
   WFree    W lets go of the lock.
   Cut      the file is truncated between two writes (OpfsFs.truncate), without the grow lock.

   Look     R gets the File, whose size is what the file has now (getFile). In OpfsFs.bytesOf it
            does so with the lock; the kept File of a stat (glanced in OpfsFs.pread) and the source
            of a copy (OpfsFs.copyFile) are from before the lock. The model takes the weaker one.
   RLock    R takes the grow lock together with other readers (OpfsFs.lengthening, shared), when
            nobody has it alone. FixReader. R's kernel knows that another tab is there, or doesn't
            know yet and takes the lock all the same (RemoteWatch.crowded).
   Read     R reads the bytes of that File, a cell at a time, from what the file is by then, up to
            the end of the File or of the file. FixSpan: it lets go of the lock after the last one
            (RFree), not before the first: the file may be cut and written past its end again
            inside the size the File has.

   NoZeros: no cell that R has read is a zero.
   Whole: once a write is over, the file has its record, or is as it was before the write.

   A reader in a tab that has just started, before the writer's tab has heard of it, can still find
   zeros (BrokenUnheard), and so can one whose peer runs a kernel from before this lock. That is a
   limit.

   Left out: a write past the end that leaves a gap, whose zeros are what the program asked for, and
   so are those of a grow (GrowFile); other writers, whom the append lock keeps apart (GrowFile); a
   root without access handles, where a write is a whole new file; a tab that dies between Last and
   Body, which leaves the zeros in the file.

   Bounds: two writes, one cut, records of three cells, a file of at most one old cell at first.

   Code (compared with this model; `npm run models -- --stamp GrowRead` after comparing again):
     src/fs/opfs.ts accessed 793075b8
     src/fs/opfs.ts positioned 2669c0c0
     src/fs/opfs.ts OpfsFs.positionedAt 21e6d2a6
     src/fs/opfs.ts OpfsFs.lengthening 90db7f50
     src/fs/opfs.ts OpfsFs.bytesOf 7e4b336d
     src/fs/opfs.ts OpfsFs.readFileBuffer 93c3fd92
     src/fs/opfs.ts OpfsFs.readVersioned f061b379
     src/fs/opfs.ts OpfsFs.pread 5dcb13cc
     src/fs/opfs.ts OpfsFs.copyFile c670a133
     src/fs/opfs.ts OpfsFs.copyInto e3a341d0
     src/fs/held-files.ts HeldFiles.use a15c72c6
*)
EXTENDS Naturals, Sequences

CONSTANTS Size, Writes, FixWriter, FixReader, FixSpan, FixLast, Heard

Zero == "zero"
Old == "old"
Rec == "rec"
Most == 1 + Writes * Size

VARIABLES file, before, room, at, k, left, cuts, w, alone, r, size, got, shared
vars == <<file, before, room, at, k, left, cuts, w, alone, r, size, got, shared>>
wVars == <<file, before, room, at, k, left, cuts, w, alone>>
rVars == <<r, size, got, shared>>

Max(a, b) == IF a > b THEN a ELSE b
Pad(f, n) == [i \in 1..Max(n, Len(f)) |-> IF i <= Len(f) THEN f[i] ELSE Zero]
Put(f, i) == [Pad(f, i) EXCEPT ![i] = Rec]
Fits(i) == i <= Len(file) \/ i <= room

Init ==
  /\ file \in {<<>>, <<Old>>}
  /\ before = file
  /\ room \in 1..Most
  /\ at = 0
  /\ k = 0
  /\ left = Writes
  /\ cuts = 1
  /\ w = "idle"
  /\ alone = FALSE
  /\ r = "idle"
  /\ size = 0
  /\ got = <<>>
  /\ shared = FALSE

Open ==
  /\ w = "idle"
  /\ left > 0
  /\ left' = left - 1
  /\ before' = file
  /\ k' = 0
  /\ \E a \in 0..Len(file) :
       /\ at' = a
       /\ w' = IF a + Size > Len(file) THEN "grows" ELSE "body"
  /\ UNCHANGED <<file, room, cuts, alone>>
  /\ UNCHANGED rVars

WLock ==
  /\ w = "grows"
  /\ FixWriter /\ Heard => ~shared
  /\ alone' = (FixWriter /\ Heard)
  /\ w' = IF FixLast THEN "last" ELSE "body"
  /\ UNCHANGED <<file, before, room, at, k, left, cuts>>
  /\ UNCHANGED rVars

Last ==
  /\ w = "last"
  /\ IF Fits(at + Size)
       THEN /\ file' = Put(file, at + Size)
            /\ w' = "body"
       ELSE /\ w' = "over"
            /\ UNCHANGED file
  /\ UNCHANGED <<before, room, at, k, left, cuts, alone>>
  /\ UNCHANGED rVars

Body ==
  /\ w = "body"
  /\ IF k < Size /\ Fits(at + k + 1)
       THEN /\ file' = Put(file, at + k + 1)
            /\ k' = k + 1
            /\ UNCHANGED w
       ELSE /\ w' = "over"
            /\ UNCHANGED <<file, k>>
  /\ UNCHANGED <<before, room, at, left, cuts, alone>>
  /\ UNCHANGED rVars

WFree ==
  /\ w = "over"
  /\ alone' = FALSE
  /\ w' = "idle"
  /\ UNCHANGED <<file, before, room, at, k, left, cuts>>
  /\ UNCHANGED rVars

Cut ==
  /\ w = "idle"
  /\ cuts > 0
  /\ cuts' = cuts - 1
  /\ file' = <<>>
  /\ UNCHANGED <<before, room, at, k, left, w, alone>>
  /\ UNCHANGED rVars

Look ==
  /\ r = "idle"
  /\ size' = Len(file)
  /\ got' = <<>>
  /\ r' = "looked"
  /\ UNCHANGED shared
  /\ UNCHANGED wVars

RLock ==
  /\ r = "looked"
  /\ FixReader => ~alone
  /\ shared' = (FixReader /\ FixSpan)
  /\ r' = "reads"
  /\ UNCHANGED <<size, got>>
  /\ UNCHANGED wVars

Read ==
  /\ r = "reads"
  /\ Len(got) < size
  /\ Len(got) < Len(file)
  /\ got' = Append(got, file[Len(got) + 1])
  /\ UNCHANGED <<r, size, shared>>
  /\ UNCHANGED wVars

RFree ==
  /\ r = "reads"
  /\ Len(got) = size \/ Len(got) >= Len(file)
  /\ shared' = FALSE
  /\ r' = "idle"
  /\ UNCHANGED <<size, got>>
  /\ UNCHANGED wVars

Next == \/ Open \/ WLock \/ Last \/ Body \/ WFree \/ Cut
        \/ Look \/ RLock \/ Read \/ RFree

Spec == Init /\ [][Next]_vars

NoZeros == \A i \in 1..Len(got) : got[i] # Zero
Finished == [i \in 1..Max(Len(before), at + Size) |->
               IF i > at /\ i <= at + Size THEN Rec ELSE before[i]]
Whole == w = "over" => file = before \/ file = Finished
====
