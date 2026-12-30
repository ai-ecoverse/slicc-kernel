---- MODULE WriteAside ----
(* How a kernel writes a file on WebKit, where createWritable() leaves a copy on the disk for ever and
   a sync access handle is always exclusive (#3093). A whole-file write goes to a hidden file that
   then takes the name, or, for a file that has no bytes, straight into the file in one write().

   One name F, in one folder. Tab A writes F: the whole file, or some bytes at its end (Append). Tab P
   does one thing to F meanwhile: it removes it, renames it to G, renames X onto it, reads it, or
   writes the whole file too. A's tab may end at any step (Crash), and then or before, a kernel
   starts in a third tab and sweeps (List, Drop).

   Announce  A holds the Web Lock slicc-unlinked:<id> of its hidden names for as long as it lives.
             FixAnnounce: before the first of them is there.
   Turn      A takes the file's turn, the lock slicc-append:<path>. P does too for all but a read
             (FixTurns), unless its kernel is an older one (Older).
   Look      in its turn, A looks whether F is there (FixLook), and else fails. WebKit's
             createSyncAccessHandle() would make the file again. A pwrite, or a writeFile that may not
             create, answers ENOENT. A writeFile that may begins again with a new file, as if it had
             begun after the removal (OpfsFs.writeFile); that second write is left out.
   Choose    a whole-file write goes in place if F is empty (FixEmpty), and aside if it has bytes.
   Put, Put2 in place: one write() of all bytes. Another tab can see half of it, but the end of A's
             tab can't cut it, as long as it is small: WebKit makes one system call of it, and killing
             it cut those of 16 MiB (#3093). FixOne: only up to IN_PLACE_BYTES, and at once. Over
             bytes that are there it would need a cut first (Cut), and A could end in between.

   PRead     a file that was opened for reading is no snapshot in WebKit: its bytes are read later
             (PBytes), at the length from before, whatever is there by then. So a tab that reads
             holds the lock slicc-grow:<path> for both, and Put, Move and a rename onto F wait for
             it (FixRead); within one tab ReadGate does the same.
   Aside     A makes the hidden file, with half of its bytes; Fill writes the rest.
             If A copies a file, and that seems changed between two parts, A drops the hidden file and
             begins again with Look, up to four times in all (WriteAside.whole, #3168). For F that is a
             later write, so it isn't modelled.
   Move      the hidden file takes the name, in one step. WebKit doesn't look whether F is open, or
             there, and puts the file inside if F is a folder. A looks again right before (Again).
             While every kernel takes turns, that isn't needed; it leaves an older kernel, or a page,
             less time to change F unseen.
   List/Drop a start lists the hidden files, asks which locks are held, and removes those of nobody.

   Whole: F never has half a file once nobody is writing it, and a file that had bytes is never empty.
   Seen: a tab that reads gets whole contents. Gone: what P removed or renamed away doesn't come back.
   Kept: no file is lost: what P renames is at its new name, unless a later write replaced its bytes.
   Safe: a start never removes a hidden file of a tab that lives. Clean: one that starts after A's
   end leaves none.

   An older kernel takes no turns: then Gone doesn't hold (BrokenLimitOlder), and that is the limit. The
   rest does (Older), so no file is lost.

   Left out: the end of the browser's storage process: whole() then begins again (again), and a move()
   that was cut is finished (StorageCut). The folder above F, which another tab can move away between Look and Move; if it makes
   one at the old name, the file lands there. The copy of a folder's files in a rename (copyBytes), which
   takes no turns, as its journal would do it again. Pages that write around the kernel. A power loss.
   The owner, mode and number, which belong to the name and which no step here touches.

   Code (compared with this model; `npm run models -- --stamp WriteAside` after comparing again):
     src/fs/write-aside.ts WriteAside.whole dbdf1bca
     src/fs/write-aside.ts WriteAside.wholeOnce e8bb3c7b
     src/fs/write-aside.ts WriteAside.inPlace 6bd2aff4
     src/fs/write-aside.ts WriteAside.aside aa18f700
     src/fs/write-aside.ts ReadGate.run 831910f4
     src/fs/opfs.ts OpfsFs.writeFile e96f25b5
     src/fs/opfs.ts OpfsFs.putAside 21725b92
     src/fs/opfs.ts OpfsFs.there 1f637ffe
     src/fs/opfs.ts OpfsFs.turn 0b42a65e
     src/fs/opfs.ts OpfsFs.renaming f25ddb38
     src/fs/opfs.ts OpfsFs.removePhysical dfaacdbb
     src/fs/opfs.ts OpfsFs.contents 7785c611
     src/fs/opfs.ts OpfsFs.placed 4c346e20
     src/fs/opfs.ts OpfsFs.ending cbec5e4d
     src/fs/opfs.ts OpfsFs.endingAt 9c82b1a3
     src/fs/opfs.ts OpfsFs.positionedAt e51c26c6
     src/fs/opfs.ts OpfsFs.lengthening e798ed4b
     src/fs/opfs.ts OpfsFs.bytesOf c3dc6bc3
     src/fs/opfs.ts OpfsFs.copyBytes 0c6a6240
     src/fs/write-aside.ts WriteAside.hidden ac8124de
*)

CONSTANTS Older, FixAnnounce, FixTurns, FixLook, FixEmpty, FixOne, FixRead

Kinds == {"remove", "away", "onto", "read", "write"}
Whole1 == {"old", "a", "olda", "x", "p"}

VARIABLES had, append, kind, f, g, hid, held, turn, grow, w, alive, p, saw, s, listed, dead, late
vars == <<had, append, kind, f, g, hid, held, turn, grow, w, alive, p, saw, s, listed, dead, late>>

Init ==
  /\ had \in {"old", "empty"} /\ append \in BOOLEAN /\ kind \in Kinds
  /\ f = had /\ g = "none" /\ hid = "none"
  /\ held = FixAnnounce /\ turn = "none" /\ grow = "none"
  /\ w = "turn" /\ alive = TRUE /\ p = "turn" /\ saw = "none"
  /\ s = "list" /\ listed = FALSE /\ dead = FALSE /\ late = FALSE

Fixed == <<had, append, kind>>
Peer == <<p, saw, g>>
Sweep == <<s, listed, dead, late>>

(* A *)
TakeTurn == /\ alive /\ w = "turn" /\ turn = "none" /\ turn' = "A" /\ w' = "look"
            /\ UNCHANGED <<Fixed, Peer, Sweep, f, hid, held, grow, alive>>
Look == /\ alive /\ w = "look"
        /\ IF FixLook /\ f = "none" THEN w' = "failed" /\ turn' = "none"
           ELSE w' = "choose" /\ UNCHANGED turn
        /\ UNCHANGED <<Fixed, Peer, Sweep, f, hid, held, grow, alive>>
Choose == /\ alive /\ w = "choose"
          /\ w' = (IF append \/ f \in {"empty", "none"} THEN "put" ELSE IF FixEmpty THEN "aside" ELSE "cut")
          /\ UNCHANGED <<Fixed, Peer, Sweep, f, hid, held, turn, grow, alive>>
Cut == /\ alive /\ w = "cut" /\ f' = "empty" /\ w' = "put"
       /\ UNCHANGED <<Fixed, Peer, Sweep, hid, held, turn, grow, alive>>
Put == /\ alive /\ w = "put" /\ (FixRead => grow = "none") /\ grow' = (IF FixRead THEN "A" ELSE grow)
       /\ f' = (IF append /\ f = "old" THEN "oldhalf" ELSE "half") /\ w' = "put2"
       /\ UNCHANGED <<Fixed, Peer, Sweep, hid, held, turn, alive>>
Put2 == /\ alive /\ w = "put2" /\ w' = "done" /\ turn' = "none"
        /\ grow' = (IF grow = "A" THEN "none" ELSE grow)
        /\ f' = (IF f = "oldhalf" THEN "olda" ELSE IF f = "half" THEN "a" ELSE f)
        /\ UNCHANGED <<Fixed, Peer, Sweep, hid, held, alive>>
Aside == /\ alive /\ w = "aside" /\ hid' = "half" /\ w' = "fill"
         /\ UNCHANGED <<Fixed, Peer, Sweep, f, held, turn, grow, alive>>
Fill == /\ alive /\ w = "fill" /\ hid # "none" /\ hid' = "a" /\ held' = TRUE /\ w' = "again"
        /\ UNCHANGED <<Fixed, Peer, Sweep, f, turn, grow, alive>>
Again == /\ alive /\ w = "again"
         /\ IF f = "none" THEN w' = "failed" /\ turn' = "none" /\ hid' = "none"
            ELSE w' = "move" /\ UNCHANGED <<turn, hid>>
         /\ UNCHANGED <<Fixed, Peer, Sweep, f, held, grow, alive>>
Move == /\ alive /\ w = "move" /\ (FixRead => grow = "none") /\ hid = "a" /\ f' = "a" /\ hid' = "none" /\ w' = "done"
        /\ turn' = "none"
        /\ UNCHANGED <<Fixed, Peer, Sweep, held, grow, alive>>
Crash == /\ alive /\ (w = "put2" => ~FixOne)
         /\ alive' = FALSE /\ held' = FALSE
         /\ turn' = (IF turn = "A" THEN "none" ELSE turn)
         /\ grow' = (IF grow = "A" THEN "none" ELSE grow)
         /\ late' = (s = "list")
         /\ UNCHANGED <<Fixed, Peer, f, hid, w, s, listed, dead>>

(* P *)
Turns == FixTurns /\ ~Older /\ kind # "read"
PTurn == /\ p = "turn" /\ (Turns => turn = "none") /\ turn' = (IF Turns THEN "P" ELSE turn)
         /\ p' = "act"
         /\ UNCHANGED <<Fixed, Sweep, saw, g, f, hid, held, grow, w, alive>>
PEnd == turn' = (IF turn = "P" THEN "none" ELSE turn)
Open == w = "put2" /\ alive
PAct == /\ p = "act" /\ kind \in {"remove", "away", "onto"} /\ ~Open /\ PEnd /\ p' = "done"
        /\ CASE kind = "remove" -> f' = "none" /\ UNCHANGED g
             [] kind = "away" -> f' = "none" /\ g' = f
             [] kind = "onto" -> f' = "x" /\ UNCHANGED g
        /\ UNCHANGED <<Fixed, Sweep, saw, hid, held, grow, w, alive>>
PWrite == /\ p = "act" /\ kind = "write" /\ ~Open /\ PEnd /\ p' = "done" /\ f' = "p"
          /\ UNCHANGED <<Fixed, Sweep, saw, g, hid, held, grow, w, alive>>
PRead == /\ p = "act" /\ kind = "read" /\ grow = "none" /\ grow' = "P" /\ p' = "bytes"
         /\ saw' = f
         /\ UNCHANGED <<Fixed, Sweep, g, f, hid, held, turn, w, alive>>
PBytes == /\ p = "bytes" /\ saw' = (IF f \in {saw, "none"} THEN f ELSE "mixed") /\ p' = "done" /\ grow' = "none"
          /\ UNCHANGED <<Fixed, Sweep, g, f, hid, held, turn, w, alive>>

(* a start in a third tab *)
List == /\ s = "list" /\ listed' = (hid # "none") /\ s' = "ask"
        /\ UNCHANGED <<Fixed, Peer, f, hid, held, turn, grow, w, alive, dead, late>>
Ask == /\ s = "ask" /\ dead' = ~held /\ s' = "drop"
       /\ UNCHANGED <<Fixed, Peer, f, hid, held, turn, grow, w, alive, listed, late>>
Drop == /\ s = "drop" /\ s' = "swept" /\ hid' = (IF listed /\ dead THEN "none" ELSE hid)
        /\ UNCHANGED <<Fixed, Peer, f, held, turn, grow, w, alive, listed, dead, late>>

Next == \/ TakeTurn \/ Look \/ Choose \/ Cut \/ Put \/ Put2 \/ Aside \/ Fill \/ Again \/ Move \/ Crash
        \/ PTurn \/ PAct \/ PWrite \/ PRead \/ PBytes \/ List \/ Ask \/ Drop
Spec == Init /\ [][Next]_vars

Writing == alive /\ w = "put2"
Whole == ~Writing => f \in Whole1 \cup {"none"} \cup (IF had = "empty" THEN {"empty"} ELSE {})
Seen == p = "done" => saw \in Whole1 \cup {"none"} \cup (IF had = "empty" THEN {"empty"} ELSE {})
Gone == p = "done" /\ kind \in {"remove", "away"} => f = "none"
Kept == p = "done" => /\ (kind = "away" => g # "none")
                      /\ (kind = "onto" /\ w \notin {"done", "put2"} => f = "x")
Safe == alive /\ w \in {"fill", "again", "move"} => hid # "none"
Clean == s = "swept" /\ late => hid = "none"
NeverSwept == ~(s = "swept" /\ late /\ listed /\ dead)
NeverPlaced == ~(w = "done" /\ had = "old" /\ ~append)
====
