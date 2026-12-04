---- MODULE HeldEnd ----
(* One tab appends with O_APPEND while a second tab writes at the end of the same file through a
   descriptor, the two taking turns, as in extend-fds-tabs-page.test.mjs: x0, y0, x1, y1 and so on
   (#1546, #1675, #2533). The first tab holds the file open the whole time, and the second has
   heard its hold.

   PeerAppend   tab A's O_APPEND write: OpfsFs.append under its append Web Lock (ending) takes the
                size of a fresh getFile and writes the record there (writeAt). It then makes the
                file that gives B its turn. Each posts a notice; the lock makes the read of the
                end and the write one step.
   Hear         a notice of A's reaches B: OpfsFs forget() counts a change, which ends every
                short-lived read B keeps (glanced compares changes). A notice may arrive late or
                never (the blind worker of the test drops every notice that names the file), so
                nothing waits for it: B sees its turn by its own lookup as well.
   Look         B reads the file and keeps the read: OpfsFs.glance, from a stat (statOf), from the
                write-back of its times 100 ms after its own write (flushFileTimes, modified) or
                from the check of a cached handle (handle).
   Expire       the short-lived read's window ends: recent(), the next 64 lookups, at most 100 ms.
   End          B's descriptor asks for the end (ctx.sync.open's f.size(), lseek(SEEK_END)):
                VfsNode.size. FixExact (#1546): the file is held by a peer (peerHeld), so exact()
                lands B's buffered writes (flush), then stats the file: statOf, whose fileOf reads
                the file again for a path a peer holds when FixFresh (#2533), and otherwise takes
                the short-lived read (snapshot, glanced) when there is one and keeps a fresh one
                (glance). Without FixExact the end is the length B last knew. A WASI program's own
                descriptor does the same in FileBuffer.size and exact, through the kernel's stat.
   Write        B writes its record at that end: VfsNode.pwrite (FileBuffer.pwrite) asks for the
                end again, the same way, and with FixThrough (#1546) a write past it goes through
                to OPFS before it returns (OpfsFs.pwrite under the same lock; its writeAt ends the
                short-lived read); otherwise it is buffered (markDirty). B then makes the file
                that gives A its turn, a create, which ends every short-lived read
                (notifyDirectories). End and Write are each one step: A cannot write in between,
                since it waits for its turn, and a Look, Hear or Expire between their reads and
                writes gives the same reads.
   Flush        the write-back of a buffered write (markDirty's timer, VfsNode.flush).
   Close        B's close, after its last record, lands what it buffered.

   Kept: every record written so far is in the file or in B's buffer, so none was overwritten.
   Exact: once B has closed, the file is x0, y0, x1, y1, ... in the order they were written.

   Bounds: N turns each. The records are the same length, so a write at an old end replaces
   exactly one record, which would give the stream #2533's final read returned (y35 where x35
   was). RemoteWatch covers how a hold is announced, heard and dropped; here A holds the file
   throughout, as the appender of #2533's test holds its descriptor until after its last record.
   A hold A drops right after an append, before B's next end, is not modelled: with the append's
   notice lost, B can then take its end from the short-lived read and overwrite the append
   (#2542). A tab that closes ends the turns, so closing the tab is left out.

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
     src/fs/opfs.ts OpfsFs.glance f5c529f3
     src/fs/opfs.ts OpfsFs.snapshot 4679aaa5
     src/fs/opfs.ts OpfsFs.fileOf 51c52d93
     src/fs/opfs.ts OpfsFs.statOf f2a46263
     src/fs/opfs.ts OpfsFs.flushFileTimes af81dd15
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

CONSTANTS N, FixFresh, FixExact, FixThrough

None == <<>>
Hole == <<"hole", 0>>
X(i) == <<"x", i>>
Y(i) == <<"y", i>>
Records == {X(i) : i \in 0..(N - 1)} \cup {Y(i) : i \in 0..(N - 1)}

VARIABLES disk, turn, xs, ys, glance, known, pending, pc, at, notice

vars == <<disk, turn, xs, ys, glance, known, pending, pc, at, notice>>

WriteAt(d, k, r) == IF k < Len(d) THEN [d EXCEPT ![k + 1] = r]
                    ELSE d \o [j \in 1..(k - Len(d)) |-> Hole] \o <<r>>

RECURSIVE Land(_, _)
Land(d, p) == IF p = <<>> THEN d ELSE Land(WriteAt(d, Head(p)[1], Head(p)[2]), Tail(p))

Read(d, g) == IF FixFresh \/ g = None THEN Len(d) ELSE g[1]

Init == /\ disk = <<>>
        /\ turn = "A"
        /\ xs = 0
        /\ ys = 0
        /\ glance = None
        /\ known = 0
        /\ pending = <<>>
        /\ pc = "wait"
        /\ at = 0
        /\ notice = FALSE

PeerAppend == /\ turn = "A" /\ xs < N
              /\ disk' = Append(disk, X(xs))
              /\ xs' = xs + 1
              /\ turn' = "B"
              /\ notice' = TRUE
              /\ UNCHANGED <<ys, glance, known, pending, pc, at>>

Hear == /\ notice
        /\ notice' = FALSE
        /\ glance' = None
        /\ UNCHANGED <<disk, turn, xs, ys, known, pending, pc, at>>

Look == /\ pc # "closed"
        /\ glance' = <<Len(disk)>>
        /\ UNCHANGED <<disk, turn, xs, ys, known, pending, pc, at, notice>>

Expire == /\ glance # None
          /\ glance' = None
          /\ UNCHANGED <<disk, turn, xs, ys, known, pending, pc, at, notice>>

End == /\ turn = "B" /\ pc = "wait" /\ ys < N
       /\ pc' = "write"
       /\ IF FixExact
            THEN LET g == IF pending = <<>> THEN glance ELSE None
                     s == Read(Land(disk, pending), g)
                 IN /\ disk' = Land(disk, pending)
                    /\ pending' = <<>>
                    /\ at' = s
                    /\ known' = s
                    /\ glance' = <<s>>
            ELSE /\ at' = known
                 /\ UNCHANGED <<disk, pending, known, glance>>
       /\ UNCHANGED <<turn, xs, ys, notice>>

Write == /\ pc = "write"
         /\ LET g == IF pending = <<>> THEN glance ELSE None
                s == IF FixExact THEN Read(Land(disk, pending), g) ELSE known
            IN IF FixThrough /\ at + 1 > s
                 THEN /\ disk' = WriteAt(IF FixExact THEN Land(disk, pending) ELSE disk, at, Y(ys))
                      /\ pending' = IF FixExact THEN <<>> ELSE pending
                 ELSE /\ disk' = IF FixExact THEN Land(disk, pending) ELSE disk
                      /\ pending' = IF FixExact THEN <<<<at, Y(ys)>>>>
                                    ELSE Append(pending, <<at, Y(ys)>>)
         /\ known' = IF at + 1 > known THEN at + 1 ELSE known
         /\ glance' = None
         /\ ys' = ys + 1
         /\ turn' = "A"
         /\ pc' = "wait"
         /\ UNCHANGED <<xs, at, notice>>

Flush == /\ pending # <<>>
         /\ disk' = Land(disk, pending)
         /\ pending' = <<>>
         /\ glance' = None
         /\ UNCHANGED <<turn, xs, ys, known, pc, at, notice>>

Close == /\ pc = "wait" /\ ys = N
         /\ disk' = Land(disk, pending)
         /\ pending' = <<>>
         /\ pc' = "closed"
         /\ UNCHANGED <<turn, xs, ys, glance, known, at, notice>>

Next == PeerAppend \/ Hear \/ Look \/ Expire \/ End \/ Write \/ Flush \/ Close

Spec == Init /\ [][Next]_vars

Range(s) == {s[i] : i \in DOMAIN s}

Written == {X(i) : i \in 0..(xs - 1)} \cup {Y(i) : i \in 0..(ys - 1)}

Want == [i \in 1..(2 * N) |-> IF i % 2 = 1 THEN X((i - 1) \div 2) ELSE Y((i - 1) \div 2)]

TypeOK == /\ xs \in 0..N /\ ys \in 0..N
          /\ turn \in {"A", "B"}
          /\ pc \in {"wait", "write", "closed"}
          /\ glance \in {None} \cup {<<s>> : s \in 0..(2 * N)}
          /\ known \in 0..(2 * N)
          /\ at \in 0..(2 * N)
          /\ notice \in BOOLEAN
          /\ Len(disk) <= 2 * N
          /\ \A i \in DOMAIN disk : disk[i] \in Records \cup {Hole}
          /\ Len(pending) <= N
          /\ \A i \in DOMAIN pending : pending[i][1] \in 0..(2 * N) /\ pending[i][2] \in Records

Kept == \A r \in Written : r \in Range(disk) \/ \E i \in DOMAIN pending : pending[i][2] = r

Exact == pc = "closed" => disk = Want
====
