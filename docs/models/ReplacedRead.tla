---- MODULE ReplacedRead ----
(* A program in tab R reads a file in Parts parts, while tab W writes a whole new file at its name, and
   somebody changes the file in place (#3133). ChangeRing and NodeSteps cover how a tab hears of a change;
   here is what a read does with one, heard or not.

   disk is <<whole, edits>>: how many whole files were written, and how many changes in place since the
   start. count is how many whole files R has been told of; pending, that one is being written.

   Begin     W tells of the new file right before it is there (OpfsFs.putWhole, RemoteWatch.replacing). FixBegin.
   Commit    the browser puts the new file at the name, one step (createWritable's close).
   End       W tells that it is there (RemoteWatch.wrote).
   Edit      a change in place, by any tab: append, pwrite, truncate. It only says "changed", or R
             never hears of it.
   Hear      R hears the next of W's messages, in the order in which they were sent (Replacements).
   Stat      R's program opens the file, or begins again: base is what the file is, and the count
             (OpfsFs.statOf, stampOf).
   Read      the next part. FixStamp: OpfsFs.pread compares the time and size of the browser's File
             with base (asOpened). If they differ, or R has heard of a change, it looks again.
   Again     R looks at the file again (RangedFile.reread, VfsNode.sees). It is a new one if the
             count has risen, and time or size differ or R wasn't sure of base (replacedSince). Then a
             program that has read a part gets ESTALE (ReadRun). Otherwise it goes on with the new
             length, as after a change in place. FixAsk: but if it has read a part and the file
             differs, R isn't sure, since the message about a new file may still be on its way.
   Ask       while R isn't sure, it reads the part, but asks the other tabs before it answers, so
             that all that W sent before is heard (RemoteWatch.replacementOf, announce).
   Wait      if a new file is being written, R waits for its end (Replacements.outcome), and
             GiveUp: for half a second at most. That needs a tab that stands still (Slow).
             If the count has risen by then, R looks again. If not, R is sure, and the part counts.

   OneFile: a program that read to the end without ESTALE read parts of one whole file.
   Linux: ESTALE only if there was a new file.

   Left out: two whole files of one size in one millisecond: R can't see that, and goes on. Kernels
   that are older than this: their new files count as changes in place. A program that writes to the
   file too: it compares nothing after its first write.
   A write that has to read the rest of its page looks again as Again does (VfsNode.onRanged), and
   never ends with ESTALE for that (#3160). A read at offset 0 begins again.

   Code (compared with this model; `npm run models -- --stamp ReplacedRead` after comparing again):
     src/fs/replaced.ts replacedSince 2070cdd6
     src/fs/replaced.ts Replacements.begins fb60d0a2
     src/fs/replaced.ts Replacements.ends e82e5a66
     src/fs/replaced.ts Replacements.outcome 4b4372a2
     src/fs/replaced.ts ReadRun.read 902686da
     src/fs/remote.ts RemoteWatch.replacedHeard 840f9ded
     src/fs/remote.ts RemoteWatch.replacing 55fd500c
     src/fs/remote.ts RemoteWatch.replacementOf 666caa10
     src/fs/opfs.ts OpfsFs.putWhole 7086345a
     src/fs/opfs.ts OpfsFs.copyInto 9185845e
     src/fs/opfs.ts OpfsFs.rewrite adfbf61c
     src/fs/opfs.ts OpfsFs.asOpened 2677f34b
     src/fs/opfs.ts OpfsFs.pread 5d96c31a
     src/fs/ranged.ts RangedFile.fetch b6d3020b
     src/fs/ranged.ts RangedFile.reread 239d848e
     src/kernel/vfs-file.ts VfsNode.sees 0484ca9d
     src/kernel/vfs-file.ts VfsNode.joined d36bd721
     src/kernel/vfs-file.ts VfsNode.onRanged 91e1a933
     src/kernel/vfs-file.ts VfsNode.readRanged e226e96e
*)
EXTENDS Naturals, Sequences

CONSTANTS Parts, FixStamp, FixAsk, FixBegin, Slow

VARIABLES disk, w, edits, sent, count, pending, dirty, r, base, sure, got
vars == <<disk, w, edits, sent, count, pending, dirty, r, base, sure, got>>

Init == /\ disk = <<0, 0>> /\ w = "idle" /\ edits = 0 /\ sent = <<>>
        /\ count = 0 /\ pending = FALSE /\ dirty = FALSE
        /\ r = "stat" /\ base = <<0, 0, 0>> /\ sure = TRUE /\ got = <<>>

Peer == <<r, base, sure, got, count, pending, dirty>>
Begin == /\ w = "idle" /\ w' = "begun" /\ sent' = (IF FixBegin THEN Append(sent, "begin") ELSE sent)
         /\ UNCHANGED <<Peer, disk, edits>>
Commit == /\ w = "begun" /\ w' = "there" /\ disk' = <<disk[1] + 1, disk[2]>>
          /\ UNCHANGED <<Peer, sent, edits>>
End == /\ w = "there" /\ w' = "done" /\ sent' = Append(sent, "end")
       /\ UNCHANGED <<Peer, disk, edits>>
Edit == /\ edits = 0 /\ edits' = 1 /\ disk' = <<disk[1], disk[2] + 1>>
        /\ UNCHANGED <<Peer, w, sent>>

Told(m) == IF m = "begin" THEN pending' = TRUE /\ UNCHANGED <<count, dirty>>
           ELSE pending' = FALSE /\ count' = count + 1 /\ dirty' = TRUE
Hear == /\ sent # <<>> /\ sent' = Tail(sent) /\ Told(Head(sent))
        /\ UNCHANGED <<disk, w, edits, r, base, sure, got>>

W == <<disk, w, edits, sent>>
Stat == /\ r = "stat" /\ r' = "read" /\ base' = <<disk[1], disk[2], count>> /\ dirty' = FALSE
        /\ UNCHANGED <<W, count, pending, sure, got>>
Same == base[1] = disk[1] /\ base[2] = disk[2]
Take(part) == /\ got' = Append(got, part)
              /\ r' = (IF Len(got) + 1 = Parts THEN "ok" ELSE "read")
Read == /\ r = "read"
        /\ IF dirty \/ (FixStamp /\ ~Same) THEN r' = "again" /\ UNCHANGED got
           ELSE IF ~sure THEN r' = "ask" /\ UNCHANGED got
           ELSE Take(disk[1])
        /\ UNCHANGED <<W, count, pending, dirty, base, sure>>
Again == /\ r = "again" /\ base' = <<disk[1], disk[2], count>> /\ dirty' = FALSE
         /\ LET new == count > base[3] /\ (~Same \/ ~sure) IN
            /\ r' = (IF new /\ got # <<>> THEN "stale" ELSE "read")
            /\ sure' = (new \/ got = <<>> \/ ~FixAsk \/ (sure /\ Same))
         /\ UNCHANGED <<W, count, pending, got>>
Ask == /\ r = "ask" /\ sent = <<>> /\ r' = "wait"
       /\ UNCHANGED <<W, count, pending, dirty, base, sure, got>>
Confirmed == /\ IF count > base[3] THEN r' = "again" /\ UNCHANGED <<got, sure>>
                ELSE Take(base[1]) /\ sure' = TRUE
             /\ UNCHANGED <<W, count, dirty, base>>
Wait == r = "wait" /\ ~pending /\ Confirmed /\ UNCHANGED pending
GiveUp == Slow /\ r \in {"ask", "wait"} /\ Confirmed /\ pending' = FALSE

Next == Begin \/ Commit \/ End \/ Edit \/ Hear \/ Stat \/ Read \/ Ask \/ Wait \/ GiveUp \/ Again
Spec == Init /\ [][Next]_vars

OneFile == r = "ok" => \A i \in 1..Parts : got[i] = got[1]
Linux == r = "stale" => disk[1] > 0
NeverStale == r # "stale"
NeverWaits == ~(r = "wait" /\ pending)
====
