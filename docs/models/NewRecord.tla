---- MODULE NewRecord ----
(* A new file whose record the metadata store doesn't take is not left behind: it is gone again, or
   it is closed and takes no byte before its record is stored.

   A program in tab A makes a file at a free name and writes "ours" into it. Its record says that only
   the owner may read it. While the disk is full the store refuses the record, though OPFS still makes
   the empty file, which costs less. Fill and Room: the disk is full, or has room, at any time.
   Another tab B of the same user may find the file in that moment.

   file     what is at the name: "none", the file that A made ("ours"), or that file once B has written
            into it ("theirs"): then it is B's. text: whose bytes it has.
   stored   its record: none, A's ("own"), or one that B has made ("theirs").
   held     A's kernel holds the owner and mode in memory (KeptRights, owed). There the file is closed.
   Asked    how the mode gets there. FALSE: with the call that makes the file (Emscripten, JS, a folder,
            a FIFO, a socket). TRUE: by a second call, whose error the C library swallows (WASIX,
            AskedMode), so that the program goes on. If another tab was there when the file was made, its
            record was stored first, as with ~Asked. So B comes later here.

   Make     the empty file. If there is one already, the program opens that: it is a later try.
   Stamp    the record. Refused: with ~Asked, unmake() in the same step looks at the file: with bytes
            (FixText) or a record of B's (FixRecord) it stays as it is; if somebody has it open (FixOpen),
            or if it can't be removed (Locked), it is held in memory (FixHold); else it is removed
            (FixUndo). The call fails. With Asked it is held in memory (askedMode, FixAsked).
   Write    what is held is stored first (recordFirst, FixFirst). If that is refused, so is the write.
   Close    the program closes the file or ends (released, storeOrDrop, FixClose): what is still held is
            stored, or if that is refused, and the file is empty, B has no record for it (FixRecord) and
            nobody has it open, it is removed.
   Again    a later try of the same program, once the first is over.
   Crash    tab A ends, and what it holds in memory goes. left: a file without a record was there then.
   POpen, PWrite, PClose, PStamp   tab B opens the file, writes "theirs" into it, closes it, or stores a
            record for it.
   why      why a file that is held is still there: B had it "open", or it is "locked".

   Secret   the file never has A's bytes without a record, but for left.
   Empty    when left becomes true, the file has none of A's bytes.
   Gone     once the call has failed, or the program is through, a file of A's without a record is only
            left if it couldn't be removed or B had it open, and then it is held; but for left.
   Theirs   no file goes that B has written into, has a record for, or has open.

   Left out: the moment between the look of unmake() and the removal, in which B can still open the
   file, as with any removal; its writes then fail. A later try after left writes into the empty file,
   which has the default mode then: so the README says. A folder whose mode is refused with Asked is
   removed at once, since nobody has it open and nothing is in it. Who waits for whom while the file is
   made (MadeName, OpenCreate, AskedMode).

   Code (compared with this model; `npm run models -- --stamp NewRecord` after comparing again):
     src/fs/opfs.ts OpfsFs.recorded f89df64b
     src/fs/opfs.ts OpfsFs.unmake 88e17763
     src/fs/opfs.ts OpfsFs.recordedMeanwhile d01fe1e6
     src/fs/opfs.ts OpfsFs.unmade eddb189c
     src/fs/opfs.ts OpfsFs.recordFirst 9edcee8e
     src/fs/opfs.ts OpfsFs.unstored 664a9b55
     src/fs/opfs.ts OpfsFs.storeOrDrop e62b9fda
     src/fs/opfs.ts OpfsFs.keepRights bd59ebf5
     src/fs/kept-rights.ts KeptRights.keep 9899749f
     src/fs/kept-rights.ts KeptRights.owed 7fb130b7
     src/mount/mount-fs.ts MountFs.askedMode c6a95c41
*)
EXTENDS Naturals

CONSTANTS Asked, FixUndo, FixHold, FixText, FixRecord, FixOpen, FixAsked, FixFirst, FixClose

VARIABLES pc, file, text, stored, held, full, popen, left, tries, lost, crashText, why
vars == <<pc, file, text, stored, held, full, popen, left, tries, lost, crashText, why>>

Init ==
  /\ pc = "start" /\ file = "none" /\ text = "none" /\ stored = "none" /\ held = FALSE
  /\ full \in BOOLEAN /\ popen = FALSE /\ left = FALSE /\ tries = 0 /\ lost = FALSE
  /\ crashText = "none" /\ why = "none"

Fill == full' = TRUE /\ ~full /\ UNCHANGED <<pc, file, text, stored, held, popen, left, tries, lost, crashText, why>>
Room == full' = FALSE /\ full /\ UNCHANGED <<pc, file, text, stored, held, popen, left, tries, lost, crashText, why>>

Make ==
  /\ pc = "start"
  /\ IF file = "none" THEN file' = "ours" /\ pc' = "stamp" ELSE UNCHANGED file /\ pc' = "write"
  /\ UNCHANGED <<text, stored, held, full, popen, left, tries, lost, crashText, why>>

Taken == text = "theirs" \/ stored = "theirs" \/ popen
Removed == file' = "none" /\ lost' = (lost \/ Taken) /\ text' = "none" /\ stored' = "none"
           /\ popen' = FALSE /\ UNCHANGED why
Waits == why' = (IF popen THEN "open" ELSE "locked")
Held == held' = (held \/ FixHold) /\ Waits /\ UNCHANGED <<file, lost, text, stored, popen>>
Stays == UNCHANGED <<file, lost, text, stored, popen, held, why>>

Unmake ==
  IF ~FixUndo THEN Stays
  ELSE IF (FixText /\ text # "none") \/ (FixRecord /\ stored # "none") THEN Stays
  ELSE IF FixOpen /\ popen THEN Held
  ELSE Held \/ (Removed /\ UNCHANGED held)

Stamp ==
  /\ pc = "stamp"
  /\ \/ /\ ~full /\ stored' = "own" /\ pc' = "write" /\ UNCHANGED <<file, text, held, popen, lost, why>>
     \/ /\ full /\ ~Asked /\ pc' = "failed" /\ Unmake
     \/ /\ full /\ Asked /\ pc' = "write" /\ held' = FixAsked
        /\ UNCHANGED <<file, text, stored, popen, lost, why>>
  /\ UNCHANGED <<full, left, tries, crashText>>

Write ==
  /\ pc = "write"
  /\ IF held /\ FixFirst /\ full THEN pc' = "wrote" /\ UNCHANGED <<text, stored, held>>
     ELSE /\ pc' = "wrote" /\ text' = "ours"
          /\ IF held /\ FixFirst
             THEN stored' = (IF stored = "theirs" THEN stored ELSE "own") /\ held' = FALSE
             ELSE UNCHANGED <<stored, held>>
  /\ UNCHANGED <<file, full, popen, left, tries, lost, crashText, why>>

Close ==
  /\ pc = "wrote" /\ pc' = "failed"
  /\ IF ~held \/ ~FixClose THEN Stays
     ELSE IF ~full
     THEN /\ stored' = (IF stored = "theirs" THEN stored ELSE "own") /\ held' = FALSE
          /\ UNCHANGED <<file, text, popen, lost, why>>
     ELSE IF text # "none" \/ (FixRecord /\ stored # "none")
     THEN held' = FALSE /\ UNCHANGED <<file, text, stored, popen, lost, why>>
     ELSE IF popen THEN Held
     ELSE Held \/ (Removed /\ held' = FALSE)
  /\ UNCHANGED <<full, left, tries, crashText>>

Again ==
  /\ pc = "failed" /\ tries < 2 /\ tries' = tries + 1 /\ pc' = "start"
  /\ UNCHANGED <<file, text, stored, held, full, popen, left, lost, crashText, why>>

Crash ==
  /\ pc # "start" /\ tries < 2 /\ tries' = tries + 1 /\ pc' = "start" /\ held' = FALSE
  /\ left' = (left \/ (file = "ours" /\ stored = "none"))
  /\ crashText' = (IF ~left /\ file = "ours" /\ stored = "none" THEN text ELSE crashText)
  /\ why' = "none" /\ UNCHANGED <<file, text, stored, full, popen, lost>>

Here == ~Asked \/ pc \notin {"start", "stamp"}
POpen ==
  /\ Here /\ file = "ours" /\ stored = "none" /\ text = "none" /\ ~popen /\ popen' = TRUE
  /\ UNCHANGED <<pc, file, text, stored, held, full, left, tries, lost, crashText, why>>
PWrite ==
  /\ popen /\ text = "none" /\ text' = "theirs" /\ file' = "theirs"
  /\ UNCHANGED <<pc, stored, held, full, popen, left, tries, lost, crashText, why>>
PClose ==
  /\ popen /\ popen' = FALSE
  /\ UNCHANGED <<pc, file, text, stored, held, full, left, tries, lost, crashText, why>>
PStamp ==
  /\ Here /\ file = "ours" /\ stored = "none" /\ ~full /\ stored' = "theirs"
  /\ UNCHANGED <<pc, file, text, held, full, popen, left, tries, lost, crashText, why>>

Next == Fill \/ Room \/ Make \/ Stamp \/ Write \/ Close \/ Again \/ Crash \/ POpen \/ PWrite
        \/ PClose \/ PStamp
Spec == Init /\ [][Next]_vars

Secret == (file = "ours" /\ text = "ours" /\ ~left) => stored # "none"
Empty == crashText # "ours"
Gone == (pc = "failed" /\ file = "ours" /\ stored = "none") => left \/ (held /\ why # "none")
Theirs == ~lost
NotLeft == ~left
NotHeld == ~(pc = "failed" /\ held)
NotStored == ~(text = "ours" /\ tries > 0 /\ ~left)
====
