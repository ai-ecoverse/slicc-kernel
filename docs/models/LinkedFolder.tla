---- MODULE LinkedFolder ----
(* In a linked folder a user reads, writes, makes and removes only files that owner and mode allow,
   while names change on the host, if the host compares keys (checkedPaths, setattrByHandle).

   The host has two folders, "open", in which the user may change names, and "shut", in which it may
   not. dir is the one that is at the name P. file is what "open" has at the name f: "mine", which the
   user may read and write, "closed", which it may not, or nothing. In "shut" f is always "closed".

   Host, at most Steps times: Folders exchanges the folder at P, Files the file in "open".

   The kernel does one thing, Op, and starts again when the host answers ESTALE or a check fails.
   Look     the attributes of the folder at P: its owner, mode and key come in one answer (wayTo).
   First    may the user go on in that folder? For a create or a removal this is before the call (settle,
            FixFirst).
   Open     the host opens P/f, if P has the key of Look (FixKey), and answers what it opened. A write
            asks to empty the file only without FixCut.
   Opened   the kernel checks owner and mode of the opened file (openAt, FixOpened).
   Cut      then it empties the file through the handle (set-opened).
   Bytes    a read opens P/f again and compares it with what was opened (ifMatch, FixMatch). A write goes
            to the open file.
   Name     the host makes or removes P/f, if P has the key of Look (FixKey).

   NotRead, NotWritten: a closed file isn't handed out, nor emptied or written. NotNamed: no name in
   "shut" is made or removed.

   Left out: folders further up, which are walked in the same way; links, which the host refuses
   (nofollow); a mode that changes between check and use; another file at the name in a removal or a
   rename, for which the rights of the folder count; hosts without keys (checksByName).

   Code (compared with this model; `npm run models -- --stamp LinkedFolder` after comparing again):
     src/mount/mount-fs.ts MountFs.wayTo c6543697
     src/mount/mount-fs.ts MountFs.settle 85362401
     src/mount/mount-fs.ts MountFs.openAt 2b763b97
     src/mount/mount-fs.ts MountFs.createMounted c77090cc
     src/mount/mount-fs.ts MountFs.removeEntry 623f3be8
     src/mount/mount-fs.ts MountFs.renameKeys 2abe2b5a
     src/mount/hostfs.ts keyedOf 2350b8f0
*)

EXTENDS Naturals

CONSTANTS Op, Steps, FixKey, FixFirst, FixCut, FixOpened, FixMatch

VARIABLES dir, file, left, pc, key, opened, got, wrote, named
vars == <<dir, file, left, pc, key, opened, got, wrote, named>>

Dirs == {"open", "shut"}
At == IF dir = "shut" THEN "closed" ELSE file
Names == Op \in {"create", "remove"}

TypeOK ==
  /\ dir \in Dirs /\ file \in {"mine", "closed", "none"} /\ left \in 0..Steps /\ key \in Dirs
  /\ opened \in {"mine", "closed", "none"} /\ got \in {"mine", "closed", "none"}
  /\ wrote \in BOOLEAN /\ named \in BOOLEAN

Init ==
  /\ dir = "open" /\ file \in {"mine", "none"} /\ left = Steps /\ pc = "look" /\ key = "open"
  /\ opened = "none" /\ got = "none" /\ wrote = FALSE /\ named = FALSE

Host == <<dir, file, left>>
Folders == /\ left > 0 /\ left' = left - 1 /\ dir' = (IF dir = "open" THEN "shut" ELSE "open")
           /\ UNCHANGED <<file, pc, key, opened, got, wrote, named>>
Files(f) == /\ left > 0 /\ left' = left - 1 /\ f # file /\ file' = f
            /\ UNCHANGED <<dir, pc, key, opened, got, wrote, named>>

Goes(to) == pc' = to /\ UNCHANGED Host
Again == Goes("look") /\ UNCHANGED <<key, opened, got, wrote, named>>
Stale == FixKey /\ dir # key

Look == /\ pc = "look" /\ key' = dir /\ Goes("first") /\ UNCHANGED <<opened, got, wrote, named>>
First ==
  /\ pc = "first"
  /\ IF Names /\ FixFirst /\ key = "shut" THEN Goes("refused") /\ UNCHANGED <<key, opened, got, wrote, named>>
     ELSE Goes(IF Names THEN "name" ELSE "open") /\ UNCHANGED <<key, opened, got, wrote, named>>
Open ==
  /\ pc = "open"
  /\ IF Stale THEN Again
     ELSE IF At = "none" THEN Goes("refused") /\ UNCHANGED <<key, opened, got, wrote, named>>
     ELSE /\ opened' = At /\ wrote' = (wrote \/ (Op = "write" /\ ~FixCut /\ At = "closed")) /\ Goes("opened")
          /\ UNCHANGED <<key, got, named>>
Opened ==
  /\ pc = "opened"
  /\ IF FixOpened /\ opened = "closed" THEN Again
     ELSE Goes(IF Op = "write" THEN "cut" ELSE "bytes") /\ UNCHANGED <<key, opened, got, wrote, named>>
Cut ==
  /\ pc = "cut" /\ wrote' = (wrote \/ opened = "closed") /\ Goes("bytes") /\ UNCHANGED <<key, opened, got, named>>
Bytes ==
  /\ pc = "bytes"
  /\ IF Op = "write" THEN wrote' = (wrote \/ opened = "closed") /\ Goes("done") /\ UNCHANGED <<key, opened, got, named>>
     ELSE IF At = "none" \/ (FixMatch /\ At # opened) THEN Again
     ELSE got' = At /\ Goes("done") /\ UNCHANGED <<key, opened, wrote, named>>
Name ==
  /\ pc = "name"
  /\ IF Stale THEN Again
     ELSE named' = (named \/ dir = "shut") /\ Goes("done") /\ UNCHANGED <<key, opened, got, wrote>>

Next == Folders \/ (\E f \in {"mine", "closed", "none"} : Files(f))
        \/ Look \/ First \/ Open \/ Opened \/ Cut \/ Bytes \/ Name
Spec == Init /\ [][Next]_vars

NotRead == got # "closed"
NotWritten == ~wrote
NotNamed == ~named
NeverAgain == ~(pc = "look" /\ key = "shut")
====
