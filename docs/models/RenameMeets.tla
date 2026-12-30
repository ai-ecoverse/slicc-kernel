---- MODULE RenameMeets ----
(* Tab A renames the file "mine" from S to T, while tab B does one thing at S, at T, or to the folder of T
   (#3125). FileRights and MadeName cover the records, WriteAside a file that is written meanwhile.

   s and t are what is at S and T: "mine", another file, a folder, or none. in is what is in a folder at T
   under the old name. up is whether the folder of T is there.

   Look     A looks at S and T, and answers ENOENT or EISDIR if it can't be done (renameOnce, moveTo).
   Move     the browser's move(), one step. It fails if S or the folder of T has gone. FixGone: A looks
            again then, says ENOENT for what has gone, and else begins again (metAnother). Without it, it
            says EIO. A look at a file at T that goes at that moment fails in the same way (Slip).
            If there is a folder at T, Chrome refuses. WebKit puts the file inside and says that it is
            done.
   Landing  so there A asks what is at T (LastingFile.landed, checkLanding). FixLanding: if it is a folder
            and the file is in it, the file goes back to S, if that is free, and A says EISDIR.
            A knows its file by the size that it had right before Move, within the turn. So another tab's
            file of the same name stays, unless it has the same size, and A's isn't missed because it was
            written after Look. The time can't tell: in WebKit a file that lands in a folder gets another.
   B        one of: remove or rename away what is at S; remove the file at T; put another file there;
            make a folder at T, if nothing is there; remove the folder of T. FixTurns: on WebKit it
            waits while A is between Look and the end, for a file at S or T that it removes or moves.

   Honest: if A says that it worked, mine was at T. If it says that it didn't, it isn't there.
   Kept: mine is somewhere, unless B removed it. Named: A never says EIO.

   Left out: something that comes to S at the moment when the file goes back: it is not replaced as long as
   it is there before the look (fileAt). Renames of folders: a folder that WebKit moves onto one that has
   just got files is merged into it. Several changes by B; A begins again up to four times.

   Code (compared with this model; `npm run models -- --stamp RenameMeets` after comparing again):
     src/fs/landing.ts checkLanding b53e9ca6
     src/fs/opfs.ts OpfsFs.rename faaf2a35
     src/fs/opfs.ts OpfsFs.metAnother 5f52cebf
     src/fs/opfs.ts OpfsFs.renameOnce 59f62a3b
     src/fs/lasting.ts LastingFile.stamped 9166048b
     src/fs/lasting.ts LastingFile.landed 4cccd6f4
     src/fs/opfs.ts OpfsFs.moveTo fb48476f
     src/fs/opfs.ts OpfsFs.renaming f25ddb38
     src/fs/opfs.ts OpfsFs.moved 7c88d9ed
*)

CONSTANTS WebKit, FixGone, FixLanding, FixTurns

Acts == {"takeS", "takeT", "putT", "folderT", "dropUp"}

VARIABLES s, t, in, up, a, b, elsewhere, removed, was
vars == <<s, t, in, up, a, b, elsewhere, removed, was>>

Init == /\ s = "mine" /\ t \in {"none", "other"} /\ in = "none" /\ up = TRUE
        /\ a = "look" /\ b \in Acts /\ elsewhere = FALSE /\ removed = FALSE /\ was = FALSE

Files == <<s, t, in, up, was>>
Look == /\ a = "look"
        /\ a' = (IF s # "mine" \/ ~up THEN "ENOENT" ELSE IF t = "folder" THEN "EISDIR" ELSE "move")
        /\ UNCHANGED <<Files, b, elsewhere, removed>>
Slip == /\ a = "move" /\ b = "done" /\ t = "none" /\ a' = (IF FixGone THEN "look" ELSE "EIO")
        /\ UNCHANGED <<Files, b, elsewhere, removed>>
Move == /\ a = "move"
        /\ IF s # "mine" \/ ~up
             THEN a' = (IF FixGone THEN "ENOENT" ELSE "EIO") /\ UNCHANGED Files
           ELSE IF t = "folder"
             THEN IF WebKit THEN s' = "none" /\ in' = "mine" /\ a' = "landing" /\ UNCHANGED <<t, up, was>>
                  ELSE a' = "EISDIR" /\ UNCHANGED Files
           ELSE s' = "none" /\ t' = "mine" /\ was' = TRUE /\ a' = "landing" /\ UNCHANGED <<in, up>>
        /\ UNCHANGED <<b, elsewhere, removed>>
Landing == /\ a = "landing"
           /\ IF FixLanding /\ t = "folder" /\ in = "mine"
                THEN /\ a' = "EISDIR" /\ UNCHANGED <<t, up, was>>
                     /\ IF s = "none" THEN s' = "mine" /\ in' = "none" ELSE UNCHANGED <<s, in>>
                ELSE a' = "ok" /\ UNCHANGED Files
           /\ UNCHANGED <<b, elsewhere, removed>>

Busy == FixTurns /\ WebKit /\ a \in {"move", "landing"}
B == /\ b # "done" /\ b' = "done" /\ UNCHANGED <<a, was>>
     /\ CASE b = "takeS" -> /\ ~Busy /\ s' = "none" /\ UNCHANGED <<t, in, up>>
                            /\ \/ s = "mine" /\ elsewhere' = TRUE /\ UNCHANGED removed
                               \/ removed' = (removed \/ s = "mine") /\ UNCHANGED elsewhere
          [] b = "takeT" -> /\ ~Busy /\ t \in {"mine", "other", "none"} /\ t' = "none"
                            /\ removed' = (removed \/ t = "mine") /\ UNCHANGED <<s, in, up, elsewhere>>
          [] b = "putT" -> /\ ~Busy /\ t \in {"mine", "other", "none"} /\ up /\ t' = "other"
                           /\ removed' = (removed \/ t = "mine") /\ UNCHANGED <<s, in, up, elsewhere>>
          [] b = "folderT" -> /\ up /\ t' = (IF t = "none" THEN "folder" ELSE t)
                              /\ UNCHANGED <<s, in, up, elsewhere, removed>>
          [] b = "dropUp" -> /\ up' = FALSE /\ t' = "none" /\ in' = "none"
                             /\ removed' = (removed \/ t = "mine" \/ in = "mine") /\ UNCHANGED <<s, elsewhere>>

Next == Look \/ Slip \/ Move \/ Landing \/ B
Spec == Init /\ [][Next]_vars

Ended == {"ok", "ENOENT", "EISDIR", "EIO"}
Honest == /\ a = "ok" => was
          /\ a \in Ended \ {"ok"} => t # "mine" /\ in # "mine"
Kept == s = "mine" \/ t = "mine" \/ in = "mine" \/ elsewhere \/ removed
Named == a # "EIO"
NeverBack == ~(a = "EISDIR" /\ s = "mine" /\ WebKit /\ b = "done")
NeverAgain == ~(a = "ok" /\ b = "done" /\ removed = FALSE /\ t = "mine")
====
