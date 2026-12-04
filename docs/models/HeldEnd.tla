---- MODULE HeldEnd ----
(* One tab appends with O_APPEND while a second tab writes at the end of the same file through a
   descriptor, the two taking turns, as in extend-fds-tabs-page.test.mjs: x0, y0, x1, y1 and so on
   (#1546, #1675, #2533). The first tab holds the file open, and the second has heard its hold.
   After its last record the first tab may close the file right away, dropping its hold (#2542).

   PeerAppend   tab A's O_APPEND write: OpfsFs.append under its append Web Lock (ending) takes the
                size of a fresh getFile and writes the record there (writeAt). It then makes the
                file that gives B its turn. Each posts a notice; the lock makes the read of the
                end and the write one step.
   Drop         A closes the file after its last record: its hold ends (RemoteWatch.hold drops it).
   HearDrop     B hears that hold end: RemoteWatch.heldBy, then OpfsFs.holdsMoved, which finds the
                path no longer held by any peer B heard of and, with FixEnded (#2542), ends B's
                short-lived read of it (unheld). With FixInFlight (#2542), a read of the file
                under way at that moment isn't kept when it finishes (glance compares the path's
                hold end with the one it started after).
   Hear         a notice of A's reaches B: OpfsFs forget() counts a change, which ends every
                short-lived read B keeps (glanced compares changes), and a read under way isn't
                kept (glance compares changes). A notice may arrive late or never (the blind
                worker of the test drops every notice that names the file), so nothing waits for
                it: B sees its turn by its own lookup as well.
   LookStart    B starts reading the file to keep the read: OpfsFs.glance's getFile, from a stat
   LookEnd      (statOf), from the write-back of its times 100 ms after its own write
                (flushFileTimes, modified) or from the check of a cached handle (handle). The
                File is what the file was when the read started; LookEnd keeps it, unless
                something ended it meanwhile.
   Expire       the short-lived read's window ends: recent(), the next 64 lookups, at most 100 ms.
   End          B's descriptor asks for the end (ctx.sync.open's f.size(), lseek(SEEK_END)):
                VfsNode.size. FixExact (#1546): when the file is held by a peer, or B has seen
                it held (peerHeld, peered), exact() lands B's buffered writes (flush), stats the
                file and sets peered to whether it is held now. The stat is statOf, whose fileOf
                reads the file again for a path a peer holds when FixFresh (#2533), and
                otherwise takes the short-lived read (snapshot, glanced) when there is one and
                keeps a fresh one (glance). Without FixExact, or when B has never seen the file
                held, the end is the length B last knew. A WASI program's own descriptor does
                the same in FileBuffer.size and exact, through the kernel's stat.
   Write        B writes its record at that end: VfsNode.pwrite (FileBuffer.pwrite) asks for the
                end again, the same way, and with FixThrough (#1546), for a file held or seen
                held, a write past it goes through to OPFS before it returns (OpfsFs.pwrite under
                the same lock; its writeAt counts a change); otherwise it is buffered
                (markDirty). B then makes the file that gives A its turn, a create, which counts
                a change (notifyDirectories). End and Write are each one step: A cannot write in
                between, since it waits for its turn, and a Look, Hear, HearDrop or Expire
                between their reads and writes gives the same reads.
   Flush        the write-back of a buffered write (markDirty's timer, VfsNode.flush).
   Close        B's close, after its last record, lands what it buffered.

   Kept: every record written so far is in the file or in B's buffer, so none was overwritten.
   Exact: once B has closed, the file is x0, y0, x1, y1, ... in the order they were written.

   Bounds: N turns each, one file, one appending tab and its hold. The records are the same
   length, so a write at an old end replaces exactly one record. RemoteWatch covers how a hold is
   announced, heard and dropped; a second holder only delays the end HearDrop stands for, and a
   path that drops out of the holds B knows of for any reason (a close or rename B heard, or its
   holder pruned as gone) is a HearDrop here. unheld keeps the last end of each path, for up to
   4096 distinct paths; the next new path forgets them all and keeps the count of ends so far
   (forgotten), so a read that started before that forgetting, with any hold ended since, isn't
   kept. One file is modelled, so the forgetting is not; peer-unheld-end.test.mjs drives a read
   across it. A tab that closes ends the turns, so closing the tab is left out.

   Code (compared with this model; `npm run models -- --stamp HeldEnd` after comparing again):
     src/fs/opfs.ts OpfsFs.append e3158696
     src/fs/opfs.ts OpfsFs.ending e1d4737e
     src/fs/opfs.ts OpfsFs.pwrite 0c8deced
     src/fs/opfs.ts OpfsFs.writeAt bd103769
     src/fs/opfs.ts OpfsFs.wrote 941a2a44
     src/fs/opfs.ts OpfsFs.forget b574f265
     src/fs/opfs.ts OpfsFs.notifyDirectories edf1fd1e
     src/fs/opfs.ts OpfsFs.recent 8013c4d2
     src/fs/opfs.ts OpfsFs.glanced ffce550c
     src/fs/opfs.ts OpfsFs.glance bac3593a
     src/fs/opfs.ts OpfsFs.snapshot 63336a22
     src/fs/opfs.ts OpfsFs.fileOf 8f7ae402
     src/fs/opfs.ts OpfsFs.statOf f2a46263
     src/fs/opfs.ts OpfsFs.flushFileTimes af81dd15
     src/fs/opfs.ts OpfsFs.handle c17817b2
     src/fs/opfs.ts OpfsFs.holdsMoved 79cc0476
     src/fs/opfs.ts OpfsFs.unheld 6a8237d0
     src/fs/remote.ts RemoteWatch.hold 8763aae7
     src/fs/remote.ts RemoteWatch.heldBy cd79cf75
     src/kernel/vfs-file.ts VfsNode.size 94440089
     src/kernel/vfs-file.ts VfsNode.peerHeld ab744ada
     src/kernel/vfs-file.ts VfsNode.exact 9c740e04
     src/kernel/vfs-file.ts VfsNode.pwrite dd63e313
     src/kernel/vfs-file.ts VfsNode.landed 75ff6f9a
     src/kernel/vfs-file.ts VfsNode.markDirty 5a6958d0
     src/kernel/vfs-file.ts VfsNode.flush cb67e93d
     src/process/wasi/wasi-files.ts FileBuffer.crowded 4cb7c8fc
     src/process/wasi/wasi-files.ts FileBuffer.exact 9f71ab31
     src/process/wasi/wasi-files.ts FileBuffer.size c16d0dc8
     src/process/wasi/wasi-files.ts FileBuffer.pwrite ffb1eb05
*)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS N, FixFresh, FixExact, FixThrough, FixEnded, FixInFlight

None == <<>>
Hole == <<"hole", 0>>
X(i) == <<"x", i>>
Y(i) == <<"y", i>>
Records == {X(i) : i \in 0..(N - 1)} \cup {Y(i) : i \in 0..(N - 1)}

VARIABLES disk, turn, xs, ys, glance, reading, known, pending, pc, at, notice, held, heard,
          peered

vars == <<disk, turn, xs, ys, glance, reading, known, pending, pc, at, notice, held, heard,
          peered>>

WriteAt(d, k, r) == IF k < Len(d) THEN [d EXCEPT ![k + 1] = r]
                    ELSE d \o [j \in 1..(k - Len(d)) |-> Hole] \o <<r>>

RECURSIVE Land(_, _)
Land(d, p) == IF p = <<>> THEN d ELSE Land(WriteAt(d, Head(p)[1], Head(p)[2]), Tail(p))

Read(d, g) == IF (FixFresh /\ heard) \/ g = None THEN Len(d) ELSE g[1]

Changed(r) == IF r = None THEN None ELSE <<r[1], FALSE>>

Exactly == FixExact /\ (peered \/ heard)

Init == /\ disk = <<>>
        /\ turn = "A"
        /\ xs = 0
        /\ ys = 0
        /\ glance = None
        /\ reading = None
        /\ known = 0
        /\ pending = <<>>
        /\ pc = "wait"
        /\ at = 0
        /\ notice = FALSE
        /\ held = TRUE
        /\ heard = TRUE
        /\ peered = FALSE

PeerAppend == /\ turn = "A" /\ xs < N /\ held
              /\ disk' = Append(disk, X(xs))
              /\ xs' = xs + 1
              /\ turn' = "B"
              /\ notice' = TRUE
              /\ UNCHANGED <<ys, glance, reading, known, pending, pc, at, held, heard, peered>>

Drop == /\ held /\ xs = N
        /\ held' = FALSE
        /\ UNCHANGED <<disk, turn, xs, ys, glance, reading, known, pending, pc, at, notice,
                       heard, peered>>

HearDrop == /\ ~held /\ heard
            /\ heard' = FALSE
            /\ glance' = IF FixEnded THEN None ELSE glance
            /\ reading' = IF FixInFlight THEN Changed(reading) ELSE reading
            /\ UNCHANGED <<disk, turn, xs, ys, known, pending, pc, at, notice, held, peered>>

Hear == /\ notice
        /\ notice' = FALSE
        /\ glance' = None
        /\ reading' = Changed(reading)
        /\ UNCHANGED <<disk, turn, xs, ys, known, pending, pc, at, held, heard, peered>>

LookStart == /\ pc # "closed" /\ reading = None
             /\ reading' = <<Len(disk), TRUE>>
             /\ UNCHANGED <<disk, turn, xs, ys, glance, known, pending, pc, at, notice, held,
                            heard, peered>>

LookEnd == /\ reading # None
           /\ glance' = IF reading[2] THEN <<reading[1]>> ELSE None
           /\ reading' = None
           /\ UNCHANGED <<disk, turn, xs, ys, known, pending, pc, at, notice, held, heard,
                          peered>>

Expire == /\ glance # None
          /\ glance' = None
          /\ UNCHANGED <<disk, turn, xs, ys, reading, known, pending, pc, at, notice, held,
                         heard, peered>>

End == /\ turn = "B" /\ pc = "wait" /\ ys < N
       /\ pc' = "write"
       /\ IF Exactly
            THEN LET g == IF pending = <<>> THEN glance ELSE None
                     s == Read(Land(disk, pending), g)
                 IN /\ disk' = Land(disk, pending)
                    /\ pending' = <<>>
                    /\ reading' = IF pending = <<>> THEN reading ELSE Changed(reading)
                    /\ at' = s
                    /\ known' = s
                    /\ glance' = <<s>>
                    /\ peered' = heard
            ELSE /\ at' = known
                 /\ UNCHANGED <<disk, pending, reading, known, glance, peered>>
       /\ UNCHANGED <<turn, xs, ys, notice, held, heard>>

Write == /\ pc = "write"
         /\ LET g == IF pending = <<>> THEN glance ELSE None
                s == IF Exactly THEN Read(Land(disk, pending), g) ELSE known
                d == IF Exactly THEN Land(disk, pending) ELSE disk
                p == IF Exactly THEN <<>> ELSE pending
            IN IF FixThrough /\ (peered \/ heard) /\ at + 1 > s
                 THEN /\ disk' = WriteAt(d, at, Y(ys))
                      /\ pending' = p
                 ELSE /\ disk' = d
                      /\ pending' = Append(p, <<at, Y(ys)>>)
         /\ peered' = IF Exactly THEN heard ELSE peered
         /\ known' = IF at + 1 > known THEN at + 1 ELSE known
         /\ glance' = None
         /\ reading' = Changed(reading)
         /\ ys' = ys + 1
         /\ turn' = "A"
         /\ pc' = "wait"
         /\ UNCHANGED <<xs, at, notice, held, heard>>

Flush == /\ pending # <<>>
         /\ disk' = Land(disk, pending)
         /\ pending' = <<>>
         /\ glance' = None
         /\ reading' = Changed(reading)
         /\ UNCHANGED <<turn, xs, ys, known, pc, at, notice, held, heard, peered>>

Close == /\ pc = "wait" /\ ys = N
         /\ disk' = Land(disk, pending)
         /\ pending' = <<>>
         /\ pc' = "closed"
         /\ UNCHANGED <<turn, xs, ys, glance, reading, known, at, notice, held, heard, peered>>

Next == \/ PeerAppend \/ Drop \/ HearDrop \/ Hear \/ LookStart \/ LookEnd \/ Expire
        \/ End \/ Write \/ Flush \/ Close

Spec == Init /\ [][Next]_vars

Range(s) == {s[i] : i \in DOMAIN s}

Written == {X(i) : i \in 0..(xs - 1)} \cup {Y(i) : i \in 0..(ys - 1)}

Want == [i \in 1..(2 * N) |-> IF i % 2 = 1 THEN X((i - 1) \div 2) ELSE Y((i - 1) \div 2)]

TypeOK == /\ xs \in 0..N /\ ys \in 0..N
          /\ turn \in {"A", "B"}
          /\ pc \in {"wait", "write", "closed"}
          /\ glance \in {None} \cup {<<s>> : s \in 0..(2 * N)}
          /\ reading \in {None} \cup {<<s, k>> : s \in 0..(2 * N), k \in BOOLEAN}
          /\ known \in 0..(2 * N)
          /\ at \in 0..(2 * N)
          /\ notice \in BOOLEAN /\ held \in BOOLEAN /\ heard \in BOOLEAN /\ peered \in BOOLEAN
          /\ Len(disk) <= 2 * N
          /\ \A i \in DOMAIN disk : disk[i] \in Records \cup {Hole}
          /\ Len(pending) <= N
          /\ \A i \in DOMAIN pending : pending[i][1] \in 0..(2 * N) /\ pending[i][2] \in Records

Kept == \A r \in Written : r \in Range(disk) \/ \E i \in DOMAIN pending : pending[i][2] = r

Exact == pc = "closed" => disk = Want
====
