---- MODULE GrowRead ----
(* A tab makes a file longer while another tab reads it. At no moment does the file have a zero that
   no program wrote, so neither a reader nor a crash of the writing tab can leave one (#1520,
   #2941). A write that is refused leaves the file as it was (#2913).

   One file on one OPFS root, with sync access handles. The file is a sequence of cells: old bytes,
   a record of W, a record of P, or a zero. W is the writing tab, which writes a record of Size
   cells Writes times, at any offset up to the end the file has then (with Appends, at the end). P
   is a writer in another tab, which appends one cell once and is told that it is stored. R is the
   reading tab, which reads the file any number of times.

   Open     W has an access handle on the file and compares the size the file has now with the end
            of its write (store in OpfsFs.positionedAt). A write that doesn't pass the end needs no
            lock.
   WLock    A write past the end takes the file's grow lock alone (OpfsFs.lengthening, exclusive).
            FixWriter. It does so only if another tab shares the root as far as W's kernel knows
            (Heard). accessed then takes the size of the file (before).
   Store    accessed: writeAll of the part past that size, from its first byte to its last, and
            then of the part inside it, a cell at a time, since the browser serves another tab at
            any moment of it. FixTail; without it the part inside goes first. FixOrder; without it
            the last byte goes first, which fills the gap with zeros, as before #2941. The disk may
            refuse any store, since others use it too, and may have stored the start of it.
   Look     cutBack, after a refusal: the size of the file now. FixCut: if it is longer than before,
            it is cut. FixSame: but not if it is longer than W's write would have made it, since
            then somebody else has written past it.
   CutBack  cutBack's truncate to the size from before. It is a second call, so a tab that takes no
            lock can write between the two.
   WFree    W lets go of the lock.
   Die      W's tab crashes, at any moment. Its lock goes with it, and what it stored stays.
   Cut      the file is truncated between two writes (OpfsFs.truncate), without the grow lock.
            On WebKit's way of writing it takes the lock (#3133), so there are fewer orders there.

   Appended P's append. "locks": P takes the grow lock too, as W does, and if W appends, they also
            take turns by the append lock (OpfsFs.endingAt). "any": W's kernel and P's haven't heard
            of each other, or P's is older than the lock, so P writes at any moment. "beyond": the
            same, but its cell lands past the end of W's write, before Look.

   RLook    R takes a File, whose size is what the file has now (getFile). For a whole read
            (OpfsFs.bytesOf) that is done over again under the lock. FixSize. For a copy
            (OpfsFs.copyFile) it needs the grow lock too, which R lets go of again. FixCopy. For a
            read of a range known from a stat (glanced in OpfsFs.pread) it needs none.
   RLock    R takes the grow lock together with other readers (OpfsFs.lengthening, shared), when
            nobody has it alone. FixReader. R's kernel knows that another tab is there, or doesn't
            know yet and takes the lock all the same (RemoteWatch.crowded).
   Read     R reads the bytes of that File, a cell at a time, from what the file is by then, up to
            the end of the File or of the file. FixSpan: it lets go of the lock after the last one
            (RFree), not before the first.

   NoHole: no cell of the file is a zero, at any moment. So a crash leaves none.
   NoZeros: no cell that R has read is a zero.
   Whole: once a write is over, the file has its record. Or, if the part past the end was refused,
     the file is as it was; if the part inside was, it is as long as it was, and has the record's
     first cells there at most.
   Kept: the file never gets shorter than the end of a record P was told is stored.
   AtRest: a whole read brings what the file was between two writes, not a part of a write, unless
     the file is cut during the read (clean). So does a copy, if the writes are appends and nobody
     cuts the file.

   Limits: a reader in a tab that W's kernel hasn't heard of yet can find a part of a write
   (BrokenUnheard), but no zeros (Unheard). A writer that hasn't been heard of loses its record if
   it lands where W's write was refused, or between Look and CutBack (BrokenUnheardCut).

   Left out: a write past the end that leaves a gap, whose zeros are what the program asked for, and
   so are those of a grow (GrowFile); where a write goes when others write too, which the append
   lock decides (GrowFile); a root without access handles, where a write is a whole new file; what a
   program does with the size of a stat, which takes no lock and can be from the middle of a write;
   WebKit, where the readers and writers of one tab take the same turns (WriteAside); and
   a power cut, after which the file system decides what was stored.

   Bounds: two writes, one cut, records of three cells, a file of at most two old cells at first.

   Code (compared with this model; `npm run models -- --stamp GrowRead` after comparing again):
     src/fs/opfs.ts accessed 203db6b3
     src/fs/opfs.ts cutBack cc8a2b66
     src/fs/opfs.ts positioned ab133b10
     src/fs/opfs.ts OpfsFs.positionedAt e51c26c6
     src/fs/opfs.ts OpfsFs.lengthening e798ed4b
     src/fs/opfs.ts OpfsFs.bytesOf c3dc6bc3
     src/fs/opfs.ts OpfsFs.readFileBuffer 8f5e3e07
     src/fs/opfs.ts OpfsFs.readVersioned f061b379
     src/fs/opfs.ts OpfsFs.pread 409af86d
     src/fs/opfs.ts OpfsFs.copyFile e2250478
     src/fs/opfs.ts OpfsFs.copyInto 9185845e
     src/fs/held-files.ts HeldFiles.use a15c72c6
*)
EXTENDS Naturals, Sequences

CONSTANTS Size, Writes, Cuts, Appends, Heard, Peer, Reader,
          FixWriter, FixOrder, FixTail, FixCut, FixSame,
          FixReader, FixSpan, FixSize, FixCopy

Zero == "zero"
Old == "old"
Rec == "rec"
Other == "other"

VARIABLES file, before, at, k, left, cuts, w, alone, told, r, size, got, shared, clean, rest
vars == <<file, before, at, k, left, cuts, w, alone, told, r, size, got, shared, clean, rest>>
rVars == <<r, size, got, shared, clean>>

Max(a, b) == IF a > b THEN a ELSE b
Min(a, b) == IF a < b THEN a ELSE b
Pad(f, n) == [i \in 1..Max(n, Len(f)) |-> IF i <= Len(f) THEN f[i] ELSE Zero]
Put(f, i) == [Pad(f, i) EXCEPT ![i] = Rec]

End == at + Size
Inside == Min(Size, Max(0, Len(before) - at))
Outside == Size - Inside
Cell(n) == IF ~FixOrder THEN IF n = 0 THEN End ELSE at + n
           ELSE IF ~FixTail THEN at + n + 1
           ELSE IF n < Outside THEN at + Inside + n + 1 ELSE at + (n - Outside) + 1

Init ==
  /\ file \in {<<>>, <<Old>>, <<Old, Old>>}
  /\ before = file
  /\ at = 0
  /\ k = 0
  /\ left = Writes
  /\ cuts = Cuts
  /\ w = "idle"
  /\ alone = FALSE
  /\ told = 0
  /\ r = "idle"
  /\ size = 0
  /\ got = <<>>
  /\ shared = FALSE
  /\ clean = TRUE
  /\ rest = {file}

Open ==
  /\ w = "idle"
  /\ left > 0
  /\ left' = left - 1
  /\ \E a \in (IF Appends THEN {Len(file)} ELSE 0..Len(file)) :
       /\ a + Size > Len(file)
       /\ at' = a
  /\ w' = "grows"
  /\ UNCHANGED <<file, before, k, cuts, alone, told, rest>>
  /\ UNCHANGED rVars

WLock ==
  /\ w = "grows"
  /\ FixWriter /\ Heard => ~shared
  /\ alone' = (FixWriter /\ Heard)
  /\ before' = file
  /\ k' = 0
  /\ w' = "stores"
  /\ UNCHANGED <<file, at, left, cuts, told, rest>>
  /\ UNCHANGED rVars

Store ==
  /\ w = "stores"
  /\ k < Size
  /\ file' = Put(file, Cell(k))
  /\ k' = k + 1
  /\ w' = IF k + 1 = Size THEN "over" ELSE w
  /\ UNCHANGED <<before, at, left, cuts, alone, told, rest>>
  /\ UNCHANGED rVars

Refuse ==
  /\ w = "stores"
  /\ w' = IF FixCut THEN "refused" ELSE "over"
  /\ UNCHANGED <<file, before, at, k, left, cuts, alone, told, rest>>
  /\ UNCHANGED rVars

Look ==
  /\ w = "refused"
  /\ w' = IF Len(file) > Len(before) /\ (FixSame => Len(file) <= End) THEN "cuts" ELSE "over"
  /\ UNCHANGED <<file, before, at, k, left, cuts, alone, told, rest>>
  /\ UNCHANGED rVars

CutBack ==
  /\ w = "cuts"
  /\ file' = SubSeq(file, 1, Len(before))
  /\ w' = "over"
  /\ UNCHANGED <<before, at, k, left, cuts, alone, told, rest>>
  /\ UNCHANGED rVars

WFree ==
  /\ w = "over"
  /\ alone' = FALSE
  /\ w' = "idle"
  /\ rest' = rest \cup {file}
  /\ UNCHANGED <<file, before, at, k, left, cuts, told>>
  /\ UNCHANGED rVars

Die ==
  /\ w \in {"grows", "stores", "refused", "cuts", "over"}
  /\ alone' = FALSE
  /\ w' = "dead"
  /\ rest' = rest \cup {file}
  /\ UNCHANGED <<file, before, at, k, left, cuts, told>>
  /\ UNCHANGED rVars

Appended ==
  /\ Peer # "none"
  /\ told = 0
  /\ Peer = "locks" => ~alone /\ ~shared
  /\ Peer = "locks" /\ Appends => w \in {"idle", "dead"}
  /\ Peer = "beyond" => w \in {"stores", "refused"} /\ Len(file) >= End
  /\ file' = Append(file, Other)
  /\ told' = Len(file) + 1
  /\ rest' = rest \cup {Append(file, Other)}
  /\ UNCHANGED <<before, at, k, left, cuts, w, alone>>
  /\ UNCHANGED rVars

Cut ==
  /\ w \in {"idle", "dead"}
  /\ cuts > 0
  /\ cuts' = cuts - 1
  /\ file' = <<>>
  /\ told' = 0
  /\ rest' = rest \cup {<<>>}
  /\ clean' = (clean /\ r # "reads")
  /\ UNCHANGED <<before, at, k, left, w, alone, r, size, got, shared>>

RLook ==
  /\ r = "idle"
  /\ Reader = "copy" /\ FixCopy => ~alone
  /\ size' = Len(file)
  /\ got' = <<>>
  /\ clean' = TRUE
  /\ r' = "looked"
  /\ UNCHANGED shared
  /\ UNCHANGED <<file, before, at, k, left, cuts, w, alone, told, rest>>

RLock ==
  /\ r = "looked"
  /\ FixReader => ~alone
  /\ shared' = (FixReader /\ FixSpan)
  /\ size' = IF Reader = "whole" /\ FixSize THEN Len(file) ELSE size
  /\ r' = "reads"
  /\ UNCHANGED <<got, clean>>
  /\ UNCHANGED <<file, before, at, k, left, cuts, w, alone, told, rest>>

Read ==
  /\ r = "reads"
  /\ Len(got) < size
  /\ Len(got) < Len(file)
  /\ got' = Append(got, file[Len(got) + 1])
  /\ UNCHANGED <<r, size, shared, clean>>
  /\ UNCHANGED <<file, before, at, k, left, cuts, w, alone, told, rest>>

RFree ==
  /\ r = "reads"
  /\ Len(got) = size \/ Len(got) >= Len(file)
  /\ shared' = FALSE
  /\ r' = "idle"
  /\ UNCHANGED <<size, got, clean>>
  /\ UNCHANGED <<file, before, at, k, left, cuts, w, alone, told, rest>>

Next == \/ Open \/ WLock \/ Store \/ Refuse \/ Look \/ CutBack \/ WFree \/ Die
        \/ Appended \/ Cut
        \/ RLook \/ RLock \/ Read \/ RFree

Spec == Init /\ [][Next]_vars

NoHole == \A i \in 1..Len(file) : file[i] # Zero
NoZeros == \A i \in 1..Len(got) : got[i] # Zero
Finished == [i \in 1..Max(Len(before), End) |->
               IF i > at /\ i <= End THEN Rec ELSE before[i]]
Partly == /\ Len(file) = Len(before)
          /\ \A i \in 1..Len(file) :
               file[i] = before[i] \/ (file[i] = Rec /\ i > at /\ i <= at + (k - Outside))
Whole == w = "over" => \/ k = Size /\ file = Finished
                       \/ k < Outside /\ file = before
                       \/ k >= Outside /\ k < Size /\ Partly
Kept == Len(file) >= told
AtRest == r = "idle" /\ clean => got = <<>> \/ got \in rest
====
