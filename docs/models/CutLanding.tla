---- MODULE CutLanding ----
(* A kernel on WebKit renames the file S to T while a folder is made at T, and the browser's storage
   process may end at any step. WebKit moves the file into the folder and says that it is done
   (RenameMeets), and a move that was cut off says so too (StorageCut). One question answers both: what
   is at T, asked on the connection that did the move.

   s and t are what is at S and T: "mine", "peer", "folder" or "none"; in is what is in the folder under
   the old name, "mine" or "theirs". gen counts the storage processes, conn is the one A is connected to.
   A knows its file by the size that it had right before the move (stamped). A file that lands in a folder
   is a copy in WebKit and gets a new time.

   Send, Do, Answer    the move (LastingFile.move). Without a result it says "done" also if it was cut.
   Landed   A asks what is at T (landed). Only a living process answers. A file: the move is done. A
            folder: A looks inside (checkLanding). FixAsk: without it, "done" is believed. FixStamp: only
            a file of its size is its own; without it, any file of the old name is.
   Back     the file in the folder goes back to S, if S is free. Else it stays, and A says EISDIR.
   BackLook A asks what is at S. FixProve: without it, the way back is believed.
   Reopen, Look   after a loss A connects again and looks at the disk (unmoved). Its file is at S: if a
            folder is at T, that is EISDIR, else it moves it again. A file at T: done. Neither: FixInside: it looks into a folder at T and takes
            back its own file. Without it, or if another file is at S, it
            can't tell and says EIO.
   Folder, Peer   another page makes a folder at T, or a file at S, once, as soon as there is none.
   Inside   or it removes A's file at T and makes a folder there, with a file of its own under the old name.

   Honest: "ok" means that the file was at T, EISDIR that it is at S, or that S was taken. Clear: EIO only
   if another page did more than to make a folder. Kept: the file is always somewhere, unless it was removed,
   and the other page's file stays where it is. Live: A answers in the end.

   Left out: files in the hidden folder, whose names nobody else has: they need no size.
   Another page's file in the folder that has the same name and size: it is taken for A's.
   Someone who changes or moves the file in the folder. Something that comes to S between the look and the way
   back, as in RenameMeets.

   Code (compared with this model; `npm run models -- --stamp CutLanding` after comparing again):
     src/fs/landing.ts checkLanding b53e9ca6
     src/fs/lasting.ts LastingFile.stamped 9166048b
     src/fs/lasting.ts LastingFile.landed 4cccd6f4
     src/fs/lasting.ts Lasting.move 00fe0940
     src/fs/lasting.ts LastingStorage.change 5820798c
     src/fs/lasting.ts LastingStorage.unmoved 27bc0b5c
*)
EXTENDS Naturals

CONSTANTS Cuts, FixAsk, FixProve, FixInside, FixStamp

VARIABLES s, t, in, gen, conn, a, did, was, folder, peer, removed
vars == <<s, t, in, gen, conn, a, did, was, folder, peer, removed>>

Init == /\ s = "mine" /\ t = "none" /\ in = "none" /\ gen = 0 /\ conn = 0
        /\ a = "send" /\ did = FALSE /\ was = FALSE /\ folder = FALSE /\ peer = "no"
        /\ removed = FALSE

Disk == <<s, t, in, was>>
Others == <<folder, peer, removed>>
Own == in = "mine" \/ (~FixStamp /\ in # "none")
Dead == conn # gen
Ended == {"ok", "EISDIR", "EIO"}

Cut == /\ gen < Cuts /\ a \notin Ended /\ gen' = gen + 1 /\ UNCHANGED <<Disk, conn, a, did, Others>>
Folder == /\ ~folder /\ t = "none" /\ folder' = TRUE /\ t' = "folder"
          /\ UNCHANGED <<s, in, was, gen, conn, a, did, peer, removed>>
Peer == /\ peer = "no" /\ s = "none" /\ a # "backflight" /\ peer' = "atS" /\ s' = "peer"
        /\ UNCHANGED <<t, in, was, gen, conn, a, did, folder, removed>>
Inside == /\ peer = "no" /\ ~folder /\ t = "mine" /\ peer' = "inside" /\ folder' = TRUE /\ removed' = TRUE
          /\ t' = "folder" /\ in' = "theirs" /\ UNCHANGED <<s, was, gen, conn, a, did>>

Send == /\ a = "send" /\ a' = "flight" /\ did' = FALSE /\ UNCHANGED <<Disk, gen, conn, Others>>
Do == /\ a = "flight" /\ ~Dead /\ ~did /\ did' = TRUE /\ s' = "none"
      /\ IF t = "folder" THEN in' = "mine" /\ UNCHANGED <<t, was>>
         ELSE t' = "mine" /\ was' = TRUE /\ UNCHANGED in
      /\ UNCHANGED <<gen, conn, a, Others>>
Answer == /\ a = "flight" /\ (did \/ Dead) /\ a' = (IF FixAsk THEN "landed" ELSE "ok")
          /\ UNCHANGED <<Disk, gen, conn, did, Others>>
Landed == /\ a = "landed"
          /\ a' = (IF Dead THEN "cut" ELSE IF t = "folder" /\ Own THEN "back" ELSE "ok")
          /\ UNCHANGED <<Disk, gen, conn, did, Others>>

Back == /\ a = "back" /\ did' = FALSE
        /\ a' = (IF Dead THEN "cut" ELSE IF s = "none" THEN "backflight" ELSE "EISDIR")
        /\ UNCHANGED <<Disk, gen, conn, Others>>
BackDo == /\ a = "backflight" /\ ~Dead /\ ~did /\ did' = TRUE /\ s' = in /\ in' = "none"
          /\ UNCHANGED <<t, was, gen, conn, a, Others>>
BackAnswer == /\ a = "backflight" /\ (did \/ Dead) /\ a' = (IF FixProve THEN "backlook" ELSE "EISDIR")
              /\ UNCHANGED <<Disk, gen, conn, did, Others>>
BackLook == /\ a = "backlook" /\ a' = (IF Dead THEN "cut" ELSE "EISDIR")
            /\ UNCHANGED <<Disk, gen, conn, did, Others>>

Reopen == /\ a = "cut" /\ a' = "look" /\ conn' = gen /\ UNCHANGED <<Disk, gen, did, Others>>
Look == /\ a = "look"
        /\ a' = (IF Dead THEN "cut" ELSE IF s = "mine" THEN (IF t = "folder" THEN "EISDIR" ELSE "send")
                 ELSE IF t = "mine" THEN "ok"
                 ELSE IF FixInside /\ s = "none" /\ t = "folder" /\ Own THEN "back" ELSE "EIO")
        /\ UNCHANGED <<Disk, gen, conn, did, Others>>

Next == Cut \/ Folder \/ Peer \/ Inside \/ Send \/ Do \/ Answer \/ Landed \/ Back \/ BackDo \/ BackAnswer
        \/ BackLook \/ Reopen \/ Look
Steps == Send \/ Do \/ Answer \/ Landed \/ Back \/ BackDo \/ BackAnswer \/ BackLook \/ Reopen \/ Look
Spec == Init /\ [][Next]_vars /\ WF_vars(Steps)

Honest == /\ a = "ok" => was
          /\ a = "EISDIR" => s = "mine" \/ (s = "peer" /\ in = "mine")
Clear == a = "EIO" => peer # "no"
Kept == /\ removed \/ "mine" \in {s, t, in}
        /\ peer = "atS" => s = "peer"
        /\ peer = "inside" => in = "theirs"
Live == <>(a \in Ended)
NeverBack == ~(a = "EISDIR" /\ s = "mine" /\ gen = 2)
====
