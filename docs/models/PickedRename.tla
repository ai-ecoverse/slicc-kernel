---- MODULE PickedRename ----
(* A rename that has to copy in a picked folder (fsa), cut off at any step, and its recovery (#3007).

   A browser can't rename a folder on disk, so the kernel copies it and removes the old one. The
   folder's own metadata is in memory, so a record of the rename is kept in IndexedDB, next to the
   stored folder handles. The next mount of the same folder reads it and undoes or finishes the
   rename. Unlike a private root (RenameJournal), other programs write this folder at any time.

   Shape:
     folder       a -> b, two files; b is not there
     ontofolder   the same, onto an empty folder b
     file         one file a -> b, where the file has no native move()
     ontofile     the same, over a file b
     case         Topic -> topic on a disk that ignores case: both names are the one place "a", and
                  spelling says which of them the folder has. Two legs: a -> t (the temporary
                  name), then t -> a

   Steps, each an await of the code:
     Take         the lock of this rename (a Web Lock). Calls on its names wait, in every tab
     Begin        the record: the names, leg 1, phase "copy"
     MakeDir      the new folder
     Create       getFile() of the source, whose size and time go in man; an empty new file
     Close        the bytes arrive, in one step. Recovery writes only into a file that is still there
                  and empty
     Copied       the record: phase "remove", with man for every file of the leg
     Remove       a file of the source goes, if its size and time are those of man
     RemoveDir    the source folder goes, if it is empty
     After        case: the record of leg 2, phase "copy"
     Drop         the record goes and the lock with it. From "leave", both folders stay, and the
                  console and kernel.mounts() say so (left)
     Boot         a mount of the folder reads the record
     Recover      it takes the lock, reads the record again, and goes on by its phase
     Check        phase "copy": every file at the new place has the bytes of its source, or is
                  empty (the one being written at the cut). Otherwise nothing is touched and both
                  stay. A file copied over another has replaced it, so that rename is finished
     Undo         a copied file goes, if it and its source are as Check saw them. Otherwise it
                  checks again from the start
     UndoDir      the new folder goes, if it is empty and the rename made it. In leg 2 of case the
                  leg then runs again
     Crash        the page goes at any step, and its lock with it. An open close() or removal may
                  still land (Land)
     Edit         another program writes or deletes a file, on either side. While the rename
                  itself runs only the source is written: what others put in the new folder
                  meanwhile is overwritten, as before
   In phase "remove" recovery runs Remove too, and also wants the file at the new place, not empty
   unless its source is (Safe).

   Values: on holds the edits a file is based on, its own included, so a file may go only when the
   other place has a file based on it. s stands for size and time and is new with every write.

   Promises:
     NoLoss       the kernel never removes the last copy of a file or of an edit, nor writes over
                  an edit
     Settled      with no edits, once nothing runs and no record is left, the folder is whole under
                  one name, the old or the new one, with nothing beside it
     Returned     a rename that returned ok is done
     Recovered    in the end no record is left

   Each PickedRenameBroken<Fix>.cfg is the protocol without that guard and must break:
     First        the record is written before the first step on disk
     Phase        phase "remove" is recorded before anything of the source goes
     CasePhase    the same for case
     Same         Check and Undo compare the files with their sources
     Stamp        Remove compares size and time with the record
     Counterpart  Safe
     Clobber      recovery doesn't write over a file that somebody filled
     Second       recovery of leg 1 goes on with leg 2
     Lock         a rename and a recovery, or two recoveries, never run at once
     LockCase     the same for case
     Reread       the record is read again under the lock
   Assumptions, and what breaks without them:
     FileLocks    a removal waits for a close() or removal on that file which the last page left
                  behind: it is refused until then, and tried again. Chrome holds the file's lock
                  until either is through, page or not
                  (FileSystemAccessFileWriterImpl::OnDisconnect, FileSystemAccessHandleBase::DoRemove).
                  BrokenFileLocks loses no file, but leaves both folders
     Window       no other program writes a file between the kernel's last look at it and its write
                  or removal: they are one step here. BrokenWindow is that window, and it stays open:
                  the API has no conditional write or removal

   Not modelled: subfolders; I/O errors (a failed copy is removed by the running rename, as before,
   and in leg 2 of case the folder then gets its old name back; a recovery that fails keeps the
   record, for the next mount); a folder without permission (nothing is read or touched until it is
   granted); a change that keeps size and time (the bytes are compared in Check, but not in Remove);
   an edit while a close() of the last page is still under way; a close() over a file that lands
   after its page is gone (ontofile); and the swap file a crash of the whole browser leaves in the
   new folder: it has no source, so both folders stay.

   Bounds: two files, which every pass over a folder takes in any order (at holds those still to do),
   one rename, MaxCrashes stops, MaxEdits edits, TwoTabs a second tab that mounts the folder at any
   time. The largest here is PickedRenameCase (4.7 M states, 18 s). PickedRenameCaseTabs with 2 and 1
   holds too (20 M states, 111 s), and PickedRenameTabs with 3 and 2 (27 M states, 143 s): run those
   by hand after changing the model.

   Code (compared with this model; `npm run models -- --stamp PickedRename` after comparing again):
     src/fs/opfs.ts OpfsFs.recordedCopy 4886272e
     src/fs/opfs.ts OpfsFs.privateCopied 7d12d820
     src/mount/picked-rename.ts PickedRenames.recordCopy 589d0d1b
     src/mount/picked-rename.ts PickedRenames.respell ddc4a434
     src/mount/picked-rename.ts PickedRenames.recover 9dac8ef5
     src/mount/picked-rename.ts PickedRenames.resume 8fda5289
     src/mount/picked-rename.ts settled 5c9f029c
     src/mount/picked-rename.ts overwritten 7c508546
     src/mount/picked-rename.ts undone 0eb53465
     src/mount/picked-rename.ts onlyCopied 8b560c9f
     src/mount/picked-rename.ts takenBack 96073ad2
     src/mount/picked-rename.ts copiedAgain 0bac3953
     src/mount/picked-rename.ts copyTo 04ff14a5
     src/mount/picked-rename.ts fill f1f2667d
     src/mount/picked-rename.ts sourceGone 4367ba47
     src/mount/picked-rename.ts cleared cd2e0f7b
     src/mount/picked-rename.ts remove e61c19fd
*)
EXTENDS Naturals, Sequences

CONSTANTS Shape, TwoTabs, MaxCrashes, MaxEdits, Window,
          FixFirst, FixPhase, FixSame, FixStamp, FixCounterpart, FixClobber, FixSecond,
          FixLock, FixReread, FileLocks

Tabs == {"one", "two"}
Folder == Shape \in {"folder", "ontofolder", "case"}
Onto == Shape \in {"ontofolder", "ontofile"}
N == IF Folder THEN 2 ELSE 1
Files == 1..N
Orders == IF N = 1 THEN {<<1>>} ELSE {<<1, 2>>, <<2, 1>>}
Places == IF Shape = "case" THEN {"a", "t"} ELSE {"a", "b"}
Legs == IF Shape = "case" THEN 2 ELSE 1
Src(l) == IF l = 1 THEN "a" ELSE "t"
Dst(l) == IF Shape # "case" THEN "b" ELSE IF l = 1 THEN "t" ELSE "a"

Empty == 0
Original == 1
Replaced == 2
FirstEdit == 3
None == [v |-> 0, s |-> 0, on |-> {}]
File(value, stamp, basis) == [v |-> value, s |-> stamp, on |-> basis]
There(c) == c.s # 0
NoStamps == [f \in Files |-> 0]
NoRecord == [phase |-> "none", leg |-> 0, man |-> NoStamps]
Copying(l) == [phase |-> "copy", leg |-> l, man |-> NoStamps]
Removing(l, m) == [phase |-> "remove", leg |-> l, man |-> m]

VARIABLES dir, disk, spelling, clock, rec, lock, late,
          pc, role, leg, at, man, seen, held, read, kept,
          crashes, edits, lost, left, result

world == <<dir, disk, spelling, clock, late>>
mine == <<pc, role, leg, at, man, seen, held, read, kept>>
seenOutside == <<crashes, edits>>
vars == <<dir, disk, spelling, clock, rec, lock, late, pc, role, leg, at, man, seen, held, read,
          kept, crashes, edits, lost, left, result>>

Init == /\ dir = [q \in Places |-> q = "a" \/ ~Folder \/ Shape = "ontofolder"]
        /\ disk = [q \in Places |-> [f \in Files |->
                     IF q = "a" THEN File(Original, 1, {Original})
                     ELSE IF Shape = "ontofile" THEN File(Replaced, 2, {}) ELSE None]]
        /\ spelling = "old"
        /\ clock = 3
        /\ rec = NoRecord
        /\ lock = "free"
        /\ late = {}
        /\ pc = [p \in Tabs |-> IF p = "one" THEN "start" ELSE IF TwoTabs THEN "off" ELSE "idle"]
        /\ role = [p \in Tabs |-> IF p = "one" THEN "live" ELSE "recover"]
        /\ leg = [p \in Tabs |-> 1]
        /\ at = [p \in Tabs |-> <<>>]
        /\ man = [p \in Tabs |-> NoStamps]
        /\ seen = [p \in Tabs |-> [f \in Files |-> <<0, 0>>]]
        /\ held = [p \in Tabs |-> None]
        /\ read = [p \in Tabs |-> NoRecord]
        /\ kept = [p \in Tabs |-> FALSE]
        /\ crashes = 0
        /\ edits = 0
        /\ lost = FALSE
        /\ left = FALSE
        /\ result = "none"

S(p) == Src(leg[p])
D(p) == Dst(leg[p])
From(p) == disk[S(p)][Head(at[p])]
To(p) == disk[D(p)][Head(at[p])]
Other(q) == CHOOSE o \in Places : o # q
Bare(q) == \A f \in Files : ~There(disk[q][f])
Busy(q, f) == FileLocks /\ \E l \in late : l.q = q /\ l.f = f

Loses(q, f) == LET c == disk[q][f]
                   o == disk[Other(q)][f]
               IN /\ There(c) /\ c.v # Empty
                  /\ ~There(o) \/ o.v = Empty \/ c.v \notin o.on

Goto(p, where) == pc' = [pc EXCEPT ![p] = where]
Step(p) == at' = [at EXCEPT ![p] = Tail(@)]
First(p) == \E order \in Orders : at' = [at EXCEPT ![p] = order]
Unlock(p) == lock' = IF lock = p THEN "free" ELSE lock

Take(p) == /\ pc[p] = "start"
           /\ FixLock => lock = "free"
           /\ lock' = IF FixLock THEN p ELSE lock
           /\ Goto(p, "begin")
           /\ UNCHANGED <<world, rec, role, leg, at, man, seen, held, read, kept, seenOutside,
                          lost, left, result>>

Begin(p) == /\ pc[p] = "begin"
            /\ rec' = IF FixFirst THEN Copying(1) ELSE rec
            /\ Goto(p, "mkdir")
            /\ UNCHANGED <<world, lock, role, leg, at, man, seen, held, read, kept, seenOutside,
                           lost, left, result>>

MakeDir(p) == /\ pc[p] = "mkdir"
              /\ dir' = [dir EXCEPT ![D(p)] = TRUE]
              /\ spelling' = IF Shape = "case" /\ D(p) = "a" /\ ~dir["a"] THEN "new" ELSE spelling
              /\ man' = [man EXCEPT ![p] = NoStamps]
              /\ kept' = [kept EXCEPT ![p] = FALSE]
              /\ First(p)
              /\ Goto(p, "copy")
              /\ UNCHANGED <<disk, clock, late, rec, lock, role, leg, seen, held, read,
                             seenOutside, lost, left, result>>

Create(p) == /\ pc[p] = "copy" /\ at[p] # <<>>
             /\ IF ~There(From(p))
                  THEN /\ Step(p)
                       /\ UNCHANGED <<pc, disk, clock, man, held>>
                  ELSE /\ man' = [man EXCEPT ![p][Head(at[p])] = From(p).s]
                       /\ held' = [held EXCEPT ![p] = From(p)]
                       /\ IF There(To(p)) THEN UNCHANGED <<disk, clock>>
                            ELSE /\ disk' = [disk EXCEPT ![D(p)][Head(at[p])] =
                                                File(Empty, clock, {})]
                                 /\ clock' = clock + 1
                       /\ Goto(p, "close")
                       /\ UNCHANGED at
             /\ UNCHANGED <<dir, spelling, late, rec, lock, role, leg, seen, read, kept,
                            seenOutside, lost, left, result>>

Free(p) == role[p] = "live" \/ ~FixClobber \/ (There(To(p)) /\ To(p).v = Empty)

Write(p) == /\ lost' = (lost \/ To(p).v >= FirstEdit)
            /\ disk' = [disk EXCEPT ![D(p)][Head(at[p])] = File(held[p].v, clock, held[p].on)]
            /\ clock' = clock + 1
            /\ Step(p)
            /\ Goto(p, "copy")

Close(p) == /\ pc[p] \in {"close", "write"}
            /\ IF pc[p] = "close" /\ ~Free(p)
                 THEN /\ Goto(p, "leave")
                      /\ UNCHANGED <<at, disk, clock, lost>>
               ELSE IF pc[p] = "close" /\ Window
                 THEN /\ Goto(p, "write")
                      /\ UNCHANGED <<at, disk, clock, lost>>
                 ELSE Write(p)
            /\ UNCHANGED <<dir, spelling, late, rec, lock, role, leg, man, seen, held, read, kept,
                           seenOutside, left, result>>

Copied(p) == /\ pc[p] = "copy" /\ at[p] = <<>>
             /\ rec' = IF FixPhase THEN Removing(leg[p], man[p]) ELSE rec
             /\ First(p)
             /\ Goto(p, "remove")
             /\ UNCHANGED <<world, lock, role, leg, man, seen, held, read, kept, seenOutside, lost,
                            left, result>>

Mine(p) == (role[p] = "live" \/ FixStamp) => From(p).s = man[p][Head(at[p])]
Safe(p) == (role[p] = "recover" /\ FixCounterpart)
             => There(To(p)) /\ (To(p).v = Empty => From(p).v = Empty)
Removes(p) == pc[p] = "remove" /\ at[p] # <<>> /\ There(From(p)) /\ Mine(p) /\ Safe(p)

Remove(p) == /\ pc[p] = "remove" /\ at[p] # <<>>
             /\ ~Busy(S(p), Head(at[p]))
             /\ IF Removes(p)
                  THEN /\ lost' = (lost \/ Loses(S(p), Head(at[p])))
                       /\ disk' = [disk EXCEPT ![S(p)][Head(at[p])] = None]
                       /\ UNCHANGED kept
                  ELSE /\ kept' = [kept EXCEPT ![p] = @ \/ There(From(p))]
                       /\ UNCHANGED <<disk, lost>>
             /\ Step(p)
             /\ UNCHANGED <<dir, spelling, clock, late, rec, lock, pc, role, leg, man, seen, held,
                            read, seenOutside, left, result>>

RemoveDir(p) == /\ pc[p] = "remove" /\ at[p] = <<>>
                /\ IF kept[p] \/ ~Bare(S(p))
                     THEN /\ Goto(p, "leave")
                          /\ UNCHANGED dir
                     ELSE /\ dir' = [dir EXCEPT ![S(p)] = ~Folder]
                          /\ Goto(p, "after")
                /\ UNCHANGED <<disk, spelling, clock, late, rec, lock, role, leg, at, man, seen,
                               held, read, kept, seenOutside, lost, left, result>>

After(p) == /\ pc[p] = "after"
            /\ IF leg[p] < Legs /\ (role[p] = "live" \/ FixSecond)
                 THEN /\ rec' = Copying(leg[p] + 1)
                      /\ leg' = [leg EXCEPT ![p] = @ + 1]
                      /\ First(p)
                      /\ Goto(p, IF role[p] = "live" THEN "mkdir" ELSE "check")
                 ELSE /\ Goto(p, "drop")
                      /\ UNCHANGED <<rec, leg, at>>
            /\ UNCHANGED <<world, lock, role, man, seen, held, read, kept, seenOutside, lost,
                           left, result>>

Drop(p) == /\ pc[p] \in {"drop", "leave"}
           /\ rec' = NoRecord
           /\ left' = (left \/ pc[p] = "leave")
           /\ result' = IF role[p] = "recover" THEN result
                        ELSE IF pc[p] = "drop" THEN "ok" ELSE "failed"
           /\ Unlock(p)
           /\ Goto(p, "idle")
           /\ UNCHANGED <<world, role, leg, at, man, seen, held, read, kept, seenOutside, lost>>

Boot(p) == /\ pc[p] = "off"
           /\ role' = [role EXCEPT ![p] = "recover"]
           /\ read' = [read EXCEPT ![p] = rec]
           /\ Goto(p, IF rec = NoRecord THEN "idle" ELSE "lock")
           /\ UNCHANGED <<world, rec, lock, leg, at, man, seen, held, kept, seenOutside, lost,
                          left, result>>

Recover(p) == /\ pc[p] = "lock"
              /\ FixLock => lock = "free"
              /\ LET now == IF FixReread THEN rec ELSE read[p]
                 IN IF now = NoRecord
                      THEN /\ Goto(p, "idle")
                           /\ UNCHANGED <<lock, leg, at, man, kept>>
                      ELSE /\ lock' = IF FixLock THEN p ELSE lock
                           /\ leg' = [leg EXCEPT ![p] = now.leg]
                           /\ man' = [man EXCEPT ![p] = now.man]
                           /\ kept' = [kept EXCEPT ![p] = FALSE]
                           /\ First(p)
                           /\ Goto(p, IF now.phase = "copy" THEN "check" ELSE "remove")
              /\ UNCHANGED <<world, rec, role, seen, held, read, seenOutside, lost, left, result>>

Same(p) == There(From(p)) /\ (To(p).v = From(p).v \/ To(p).v = Empty)

Check(p) == /\ pc[p] = "check"
            /\ IF at[p] = <<>> THEN First(p) /\ Goto(p, "undo") /\ UNCHANGED <<seen, man>>
               ELSE IF Shape = "ontofile"
                 THEN /\ IF There(From(p)) /\ There(To(p)) /\ To(p).v = From(p).v
                           THEN /\ man' = [man EXCEPT ![p][1] = From(p).s]
                                /\ Goto(p, "copy")
                                /\ Step(p)
                           ELSE Goto(p, "drop") /\ UNCHANGED <<man, at>>
                      /\ UNCHANGED seen
               ELSE IF ~There(To(p)) \/ ~FixSame \/ Same(p)
                 THEN /\ seen' = [seen EXCEPT ![p][Head(at[p])] = <<From(p).s, To(p).s>>]
                      /\ Step(p)
                      /\ UNCHANGED <<pc, man>>
                 ELSE Goto(p, "leave") /\ UNCHANGED <<at, seen, man>>
            /\ UNCHANGED <<world, rec, lock, role, leg, held, read, kept, seenOutside, lost, left,
                           result>>

AsSeen(p) == ~FixSame \/ seen[p][Head(at[p])] = <<From(p).s, To(p).s>>
Undoes(p) == pc[p] = "undo" /\ at[p] # <<>> /\ There(To(p)) /\ AsSeen(p)

Undo(p) == /\ pc[p] = "undo" /\ at[p] # <<>>
           /\ ~Busy(D(p), Head(at[p]))
           /\ IF ~There(To(p)) THEN Step(p) /\ UNCHANGED <<pc, disk, lost>>
              ELSE IF Undoes(p)
                THEN /\ lost' = (lost \/ Loses(D(p), Head(at[p])))
                     /\ disk' = [disk EXCEPT ![D(p)][Head(at[p])] = None]
                     /\ Step(p)
                     /\ UNCHANGED pc
                ELSE First(p) /\ Goto(p, "check") /\ UNCHANGED <<disk, lost>>
           /\ UNCHANGED <<dir, spelling, clock, late, rec, lock, role, leg, man, seen, held, read,
                          kept, seenOutside, left, result>>

UndoDir(p) == /\ pc[p] = "undo" /\ at[p] = <<>>
              /\ IF ~Bare(D(p)) THEN First(p) /\ Goto(p, "check") /\ UNCHANGED dir
                 ELSE /\ dir' = IF Folder /\ ~Onto THEN [dir EXCEPT ![D(p)] = FALSE] ELSE dir
                      /\ Goto(p, IF leg[p] = 1 THEN "drop" ELSE "mkdir")
                      /\ UNCHANGED at
              /\ UNCHANGED <<disk, spelling, clock, late, rec, lock, role, leg, man, seen, held,
                             read, kept, seenOutside, lost, left, result>>

Pending(p) == IF pc[p] \in {"close", "write"}
                THEN {[op |-> "close", q |-> D(p), f |-> Head(at[p]), c |-> held[p]]}
              ELSE IF Removes(p) THEN {[op |-> "remove", q |-> S(p), f |-> Head(at[p]), c |-> None]}
              ELSE IF Undoes(p) THEN {[op |-> "remove", q |-> D(p), f |-> Head(at[p]), c |-> None]}
              ELSE {}

Crash(p) == /\ crashes < MaxCrashes
            /\ pc[p] \notin {"off", "idle"}
            /\ crashes' = crashes + 1
            /\ \/ late' = late
               \/ /\ Shape # "ontofile"
                  /\ late' = late \cup Pending(p)
            /\ Goto(p, "off")
            /\ Unlock(p)
            /\ UNCHANGED <<dir, disk, spelling, clock, rec, role, leg, at, man, seen, held, read,
                           kept, edits, lost, left, result>>

Land(l) == /\ l \in late
           /\ late' = late \ {l}
           /\ \/ UNCHANGED <<disk, clock>>
              \/ /\ dir[l.q]
                 /\ disk' = [disk EXCEPT ![l.q][l.f] =
                               IF l.op = "close" THEN File(l.c.v, clock, l.c.on) ELSE None]
                 /\ clock' = IF l.op = "close" THEN clock + 1 ELSE clock
           /\ UNCHANGED <<dir, spelling, rec, lock, mine, seenOutside, lost, left, result>>

Edit(q, f) == /\ edits < MaxEdits /\ late = {}
              /\ \/ role["one"] = "recover" \/ pc["one"] \in {"off", "idle"}
                 \/ q = "a" /\ dir["a"] /\ leg["one"] = 1
              /\ edits' = edits + 1
              /\ \/ /\ disk' = [disk EXCEPT ![q][f] = File(FirstEdit + edits, clock,
                                                        @.on \cup {FirstEdit + edits})]
                    /\ clock' = clock + 1
                    /\ dir' = [dir EXCEPT ![q] = TRUE]
                    /\ spelling' = IF q = "a" /\ ~dir["a"] THEN "old" ELSE spelling
                 \/ /\ There(disk[q][f])
                    /\ disk' = [disk EXCEPT ![q][f].v = 0, ![q][f].s = 0]
                    /\ UNCHANGED <<clock, dir, spelling>>
              /\ UNCHANGED <<rec, lock, late, mine, crashes, lost, left, result>>

Run(p) == \/ Take(p) \/ Begin(p) \/ MakeDir(p) \/ Create(p) \/ Close(p) \/ Copied(p) \/ Remove(p)
          \/ RemoveDir(p) \/ After(p) \/ Drop(p) \/ Boot(p) \/ Recover(p) \/ Check(p) \/ Undo(p)
          \/ UndoDir(p)

Next == \/ \E p \in Tabs : Run(p) \/ Crash(p)
        \/ \E l \in late : Land(l)
        \/ \E q \in Places, f \in Files : Edit(q, f)

Spec == /\ Init /\ [][Next]_vars
        /\ \A p \in Tabs : WF_vars(Run(p))
        /\ WF_vars(\E l \in late : Land(l))

TypeOK == /\ spelling \in {"old", "new"}
          /\ rec.phase \in {"none", "copy", "remove"}
          /\ lock \in Tabs \cup {"free"}
          /\ \A p \in Tabs : at[p] \in Orders \cup {<<2>>, <<1>>, <<>>} /\ leg[p] \in 1..Legs

NoLoss == ~lost

AtRest == rec = NoRecord /\ late = {} /\ \A p \in Tabs : pc[p] \in {"off", "idle", "start"}
Whole(q) == dir[q] /\ \A f \in Files : There(disk[q][f]) /\ disk[q][f].v = Original
Gone(q) == Bare(q) /\ (Folder => ~dir[q])
Before == CASE Shape = "case" -> Whole("a") /\ Gone("t") /\ spelling = "old"
            [] Shape = "ontofolder" -> Whole("a") /\ dir["b"] /\ Bare("b")
            [] Shape = "ontofile" -> Whole("a") /\ disk["b"][1].v = Replaced
            [] OTHER -> Whole("a") /\ Gone("b")
Done == IF Shape = "case" THEN Whole("a") /\ Gone("t") /\ spelling = "new"
        ELSE Whole("b") /\ Gone("a")

Settled == AtRest /\ edits = 0 => ~left /\ (Before \/ Done)
Returned == result = "ok" /\ edits = 0 => Done
Recovered == <>[](rec = NoRecord)
====
