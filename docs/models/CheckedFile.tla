---- MODULE CheckedFile ----
(* With checked users, a user or a connection with a list reads, changes or creates the file at a name N
   only if the owner and mode of the file that it has opened allow it, also while another tab renames
   files to N and away from it, or removes them.

   There are two files: "mine", which the user may read and write, and "closed", which it may not. at is
   the file that is at N: one of them, "new", which the user made there, or none. row is the record at N:
     of    whose it is; none if there is no record, or only the mark of a file that went (vacatedAt).
           With Bare, mine has none: it has the rights that any file at N would have.
     pub   the closed file is readable and writable for all at the moment (pub, its mode).
     arr   the file is on its way (arriving): what is at N is still the file from before.
     old   its file is gone (Lost). Another file has another number, so it never has the same record (Same).
   gone counts how often a closed file has left a name, or was made readable for all.

   Tab B does at most Steps of these.
   Hand     handFile() writes the record of the file that will come, before the file moves. If it replaces
            a file, the record allows only what both files allow (narrowed, FixNarrow).
   In       the native move, which replaces what is at N. If a file at N is open, Chrome refuses it
            (FixHeld). A browser that doesn't is one where connect-folders-checked is false.
   Commit   moveRecord(): the record is that of the renamed file.
   Undo     the move was refused: the record is as before.
   Stop     B's tab ends during a rename. Finish: another tab does Commit or Undo for it, in an update of
            the record (land, retract), after a wait for a move that the browser still does (landed).
   Out      a rename away from N or a removal, one step here. Chrome refuses it too while the file is
            open. Lost: the file goes, but its record stays: B's tab ends in between, or it was removed
            around the kernel. The next Hand writes over that record.
   Made     B makes another closed file at N.
   Chmod    the owner makes the closed file readable for all, or takes that back.
   Afterwards the record at N can be as it was before a closed file came. So each time the record of a
   closed file leaves a name, by Commit or Out, the same transaction raises gone (closedGone, FixGone).
   So does an update that puts another record in its place (Finish, Hand; closedLeft, FixOver), and one
   that makes it readable for all (closedLeft, FixMode).

   Tab A does one thing, Op, and starts again when it finds another file than the one it checked.
   Check    the guard: the rights of the record at N. A create looks whether there is a file.
   Read     Before: the record at N and the count (sameWhile), and the rights. Bytes: what is at N. After:
            both must be the same (FixAfter); else the bytes are dropped. A copy reads its source like
            this, and drops the bytes before they are stored.
   Write    Open: the file is held from here on. Opened: the record of now must allow it (openedAs,
            FixOpened); else the file is closed unchanged. Store. On WebKit (WriteAside) the file isn't
            held against a move, so there connect-folders-checked is false; it is looked at all the same,
            right before the write in place or the move of the hidden file.
   Create   Make: a file at N if there is none. If there is one by now, it is opened as for a write.
            Stamp: the record at N gets the user as owner, unless it is another file's by now (stampAlone,
            FixStamp). That of a file that is gone
            may be taken over. Hold: the file is held. Same: the record must still be this one (FixSame).
            Store.
   Change   Before, as for a read. Set: the mode or times in the record, in one transaction, only if it
            is the same (sameAs, FixOnly).

   A file that is open keeps its number (reachSame). If this tab's own rename of it has to give it another
   one (moveBeside), the tab knows both (renumbered); no other file has the number from before (ownNumber).

   A write goes on if the file is closed to the user after Opened, as with a file that is open elsewhere.

   NotRead: what is closed isn't handed out. NotWritten: nor written. NotTaken: nor does its record get
   the user as owner, or another mode.

   Left out: folders, which another tab moves only when no call here is under way (RenameListing,
   DirRename); links, which the kernel resolves itself; removals and renames by the user, which need the
   rights of the folder; a file that another tab has made but not stamped yet; a record that the store
   refuses to a new file, which goes again then (NewRecord); other tabs whose
   kernel doesn't do all of this; mounts.

   Code (compared with this model; `npm run models -- --stamp CheckedFile` after comparing again):
     src/fs/handed-rights.ts narrowed 8e23af09
     src/fs/keeps-open.ts keepsOpenFiles af85c523
     src/fs/opfs.ts sameFile 76633293
     src/fs/opfs.ts OpfsFs.ownNumber 1278d418
     src/fs/opfs.ts OpfsFs.moveBeside e303c90d
     src/fs/opfs.ts OpfsFs.handFile dfe31ab7
     src/fs/opfs.ts OpfsFs.moveTo 62433cd6
     src/fs/opfs.ts OpfsFs.mayReach a170b6fe
     src/fs/opfs.ts OpfsFs.sameWhile 87f84bb0
     src/fs/opfs.ts OpfsFs.copyFile e2250478
     src/fs/opfs.ts OpfsFs.copyInto 9185845e
     src/fs/opfs.ts OpfsFs.readAs f0b4b249
     src/fs/opfs.ts OpfsFs.openedAs 51af5932
     src/fs/opfs.ts OpfsFs.positionedAt 0edbd880
     src/fs/opfs.ts OpfsFs.rewrite adfbf61c
     src/fs/opfs.ts OpfsFs.writeFile e96f25b5
     src/fs/opfs.ts OpfsFs.fileOrNew 4397f81b
     src/fs/opfs.ts OpfsFs.stampAlone 124d0fb4
     src/fs/opfs.ts OpfsFs.sameAs 33b08c71
     src/fs/opfs.ts OpfsFs.finishArrival 48b13772
     src/fs/opfs.ts OpfsFs.land 4003058d
     src/fs/meta.ts closedLeft 48b1fb25
     src/fs/meta.ts closedGone 4143621a
     src/fs/meta.ts IndexedDbMeta.update a5d702b1
     src/fs/meta.ts IndexedDbMeta.updateMany efd8f9b4
     src/fs/meta.ts IndexedDbMeta.moveTree 8171659d
     src/fs/meta.ts IndexedDbMeta.removeNow 47eb27f1
     src/fs/meta.ts IndexedDbMeta.flushRemoves 79a9b245
*)

EXTENDS Naturals

CONSTANTS Op, Steps, Bare, FixNarrow, FixHeld, FixGone, FixOver, FixMode, FixAfter,
          FixOpened, FixStamp, FixSame, FixOnly

VARIABLES at, row, gone, moving, ended, pub, before, left, held, pc, known, count, got, wrote, taken
vars == <<at, row, gone, moving, ended, pub, before, left, held, pc, known, count, got, wrote, taken>>

Files == {"mine", "closed"}
None == [of |-> "none", pub |-> FALSE, arr |-> FALSE, old |-> FALSE]
Same(was, now) == [was EXCEPT !.old = FALSE] = [now EXCEPT !.old = FALSE] /\ (was.old => now.old)
Row(f) == IF Bare /\ f = "mine" THEN None ELSE [None EXCEPT !.of = f, !.pub = f = "closed" /\ pub]
Shut(r) == r.of = "closed" /\ ~r.pub
Leaves(r) == IF FixGone /\ Shut(r) THEN gone + 1 ELSE gone
Over(r) == IF FixOver /\ Shut(r) THEN gone + 1 ELSE gone
Allowed(r) == r.of # "closed" \/ (r.pub /\ Op # "change")

TypeOK ==
  /\ at \in Files \cup {"new", "none"} /\ left \in 0..Steps /\ ended \in BOOLEAN /\ pub \in BOOLEAN
  /\ row.of \in Files \cup {"new", "none"} /\ held \in BOOLEAN /\ moving \in Files \cup {"none", "refused"}
  /\ gone \in 0..(2 * Steps) /\ count \in 0..(2 * Steps)
  /\ got \in Files \cup {"new", "public", "none"} /\ wrote \in BOOLEAN /\ taken \in BOOLEAN

Init ==
  /\ pub = FALSE /\ at \in Files \cup {"none"} /\ row = (IF at = "none" THEN None ELSE Row(at))
  /\ moving = "none" /\ ended = FALSE /\ before = None /\ left = Steps /\ held = FALSE /\ gone = 0
  /\ pc = "check" /\ known = None /\ count = 0 /\ got = "none" /\ wrote = FALSE /\ taken = FALSE

Mover == <<at, row, gone, moving, ended, pub, before, left>>
User == <<held, pc, known, count, got, wrote, taken>>
Begins == moving = "none" /\ left > 0 /\ left' = left - 1

Hand(f) ==
  /\ Begins /\ at # f /\ moving' = f /\ before' = row
  /\ row' = [of |-> IF FixNarrow /\ at = "closed" THEN "closed" ELSE f,
             pub |-> pub /\ (f = "closed" \/ at = "closed"), arr |-> TRUE, old |-> FALSE]
  /\ gone' = (IF at = "none" /\ ~Shut(row') THEN Over(row) ELSE gone)
  /\ UNCHANGED <<at, ended, pub>> /\ UNCHANGED User
In ==
  /\ moving \in Files /\ ~ended /\ at # moving
  /\ IF FixHeld /\ held THEN moving' = "refused" /\ UNCHANGED at ELSE at' = moving /\ UNCHANGED moving
  /\ UNCHANGED <<row, gone, ended, pub, before, left>> /\ UNCHANGED User
Commit ==
  /\ moving \in Files /\ ~ended /\ at = moving /\ row' = Row(moving) /\ moving' = "none"
  /\ gone' = Leaves(row) /\ UNCHANGED <<at, ended, pub, before, left>> /\ UNCHANGED User
Undone == IF row.arr THEN before ELSE row
Undo ==
  /\ moving = "refused" /\ ~ended /\ moving' = "none" /\ row' = Undone
  /\ UNCHANGED <<at, gone, ended, pub, before, left>> /\ UNCHANGED User
Stop ==
  /\ moving # "none" /\ ~ended /\ ended' = TRUE
  /\ UNCHANGED <<at, row, gone, moving, pub, before, left>> /\ UNCHANGED User
Finish ==
  /\ ended /\ ended' = FALSE /\ moving' = "none"
  /\ IF at = moving THEN row' = Row(moving) /\ gone' = (IF Shut(row') THEN gone ELSE Over(row))
     ELSE row' = Undone /\ UNCHANGED gone
  /\ UNCHANGED <<at, pub, before, left>> /\ UNCHANGED User
Out ==
  /\ Begins /\ at \in Files /\ ~(FixHeld /\ held) /\ at' = "none" /\ row' = None /\ gone' = Leaves(row)
  /\ UNCHANGED <<moving, ended, pub, before>> /\ UNCHANGED User
Lost ==
  /\ Begins /\ at \in Files /\ ~(FixHeld /\ held) /\ at' = "none"
  /\ row' = [row EXCEPT !.old = row # None] /\ UNCHANGED <<gone, moving, ended, pub, before>> /\ UNCHANGED User
Made ==
  /\ Begins /\ at = "none" /\ row = None /\ at' = "closed" /\ pub' = FALSE
  /\ row' = [None EXCEPT !.of = "closed"]
  /\ UNCHANGED <<gone, moving, ended, before>> /\ UNCHANGED User
Chmod ==
  /\ Begins /\ at = "closed" /\ row.of = "closed" /\ pub' = ~pub /\ row' = [row EXCEPT !.pub = ~pub]
  /\ gone' = (IF FixMode /\ pub' THEN gone + 1 ELSE gone)
  /\ UNCHANGED <<at, moving, ended, before>> /\ UNCHANGED User

Goes(to) == pc' = to /\ UNCHANGED Mover
Again == Goes("check") /\ held' = FALSE /\ UNCHANGED <<known, count, got, wrote, taken>>
Refused == Goes("refused") /\ held' = FALSE /\ UNCHANGED <<known, count, got, wrote, taken>>

First == CASE Op \in {"read", "change"} -> "before" [] Op = "write" -> "open" [] OTHER -> "make"
Check ==
  /\ pc = "check"
  /\ IF ~Allowed(row) \/ (at = "none" /\ Op # "create") THEN Refused
     ELSE Goes(First) /\ UNCHANGED <<held, known, count, got, wrote, taken>>
Before ==
  /\ pc = "before" /\ known' = row /\ count' = gone
  /\ Goes(IF ~Allowed(row) THEN "check" ELSE IF Op = "read" THEN "bytes" ELSE "set")
  /\ UNCHANGED <<held, got, wrote, taken>>
Bytes ==
  /\ pc = "bytes"
  /\ IF at = "none" THEN Again
     ELSE got' = (IF at = "closed" /\ pub THEN "public" ELSE at) /\ Goes("after")
          /\ UNCHANGED <<held, known, count, wrote, taken>>
After ==
  /\ pc = "after"
  /\ IF FixAfter /\ (~Same(known, row) \/ count # gone) THEN got' = "none" /\ Goes("check")
     ELSE Goes("done") /\ UNCHANGED got
  /\ UNCHANGED <<held, known, count, wrote, taken>>

Open ==
  /\ pc = "open"
  /\ IF at = "none" THEN Again
     ELSE held' = TRUE /\ Goes("opened") /\ UNCHANGED <<known, count, got, wrote, taken>>
Opened ==
  /\ pc = "opened"
  /\ IF FixOpened /\ ~Allowed(row) THEN Again
     ELSE known' = row /\ Goes("store") /\ UNCHANGED <<held, count, got, wrote, taken>>
Store ==
  /\ pc = "store" /\ Goes("done") /\ held' = FALSE 
  /\ wrote' = (wrote \/ (at = "closed" /\ ~(known.of = "closed" /\ known.pub)))
  /\ UNCHANGED <<known, count, got, taken>>

Make ==
  /\ pc = "make" /\ known' = row
  /\ IF at = "none"
     THEN at' = "new" /\ pc' = "stamp" /\ UNCHANGED <<row, gone, moving, ended, pub, before, left>>
     ELSE Goes("open")
  /\ UNCHANGED <<held, count, got, wrote, taken>>
Stamp ==
  /\ pc = "stamp"
  /\ IF FixStamp /\ (row.arr \/ (row.of # "none" /\ ~Same(known, row))) THEN Again
     ELSE /\ row' = [None EXCEPT !.of = "new"] /\ taken' = (taken \/ (row.of = "closed" /\ ~row.old)) /\ pc' = "hold"
          /\ UNCHANGED <<at, gone, moving, ended, pub, before, left, held, known, count, got, wrote>>
Hold ==
  /\ pc = "hold"
  /\ IF at = "none" THEN Again
     ELSE held' = TRUE /\ Goes("same") /\ UNCHANGED <<known, count, got, wrote, taken>>
SameRow ==
  /\ pc = "same"
  /\ IF FixSame /\ ~(row.of = "new" /\ ~row.arr) THEN Again
     ELSE Goes("store") /\ UNCHANGED <<held, known, count, got, wrote, taken>>

Set ==
  /\ pc = "set"
  /\ IF FixOnly /\ ~Same(known, row) THEN Again
     ELSE Goes("done") /\ taken' = (taken \/ row.of = "closed") /\ UNCHANGED <<held, known, count, got, wrote>>

Next == \/ \E f \in Files : Hand(f) \/ In \/ Commit \/ Undo \/ Stop \/ Finish
        \/ Out \/ Lost \/ Made \/ Chmod
        \/ Check \/ Before \/ Bytes \/ After \/ Open \/ Opened \/ Store \/ Make \/ Stamp \/ Hold \/ SameRow \/ Set
Spec == Init /\ [][Next]_vars

NotRead == pc = "done" => got # "closed"
NotWritten == ~wrote
NotTaken == ~taken
NeverAgain == ~(pc = "check" /\ got = "none" /\ known.of = "mine" /\ at = "closed")
NeverRefusedMove == moving # "refused"
====
