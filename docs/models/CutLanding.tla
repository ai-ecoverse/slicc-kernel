---- MODULE CutLanding ----
(* A kernel on WebKit renames the file S to T while a folder is made at T, and the browser's storage
   process may end at any step. WebKit moves the file into the folder and says that it is done
   (RenameMeets), and a move that was cut off says so too (StorageCut). One question answers both: what
   is at T, asked on the connection that did the move.

   s and t are what is at S and T: "mine", "peer", "folder" or "none"; in is what is in the folder under
   the old name. gen counts the storage processes, conn is the one A is connected to.

   Send, Do, Answer    the move (LastingFile.move). Without a result it says "done" also if it was cut.
   Landed   A asks what is at T (landed). Only a living process answers. A file: the move is done. A
            folder: A looks inside (checkLanding). FixAsk: without it, "done" is believed.
   Back     the file in the folder goes back to S, if S is free. Else it stays, and A says EISDIR.
   BackLook A asks what is at S. FixProve: without it, the way back is believed.
   Reopen, Look   after a loss A connects again and looks at the disk (unmoved). Its file is at S: it
            moves it again. A file at T: done. Neither: FixInside: it looks into a folder at T and takes
            back the file with the size and time of its own.  Without it, or if another file is at S, it
            can't tell and says EIO.
   Folder, Peer   another page makes a folder at T, or a file at S, once, as soon as there is none.

   Honest: "ok" means that the file was at T, EISDIR that it is at S, or that S was taken. Clear: EIO only
   if another file came to S. Kept: the file is always somewhere, and nothing replaces the other one.
   Live: A answers in the end.

   Left out: a file that was never looked at has no size and time to compare, so that is EIO after a loss.
   Someone who changes or moves the file in the folder. Something that comes to S between the look and the way
   back, as in RenameMeets.

   Code (compared with this model; `npm run models -- --stamp CutLanding` after comparing again):
     src/fs/landing.ts checkLanding 92bc9aed
     src/fs/lasting.ts LastingFile.landed b3ba3b6e
     src/fs/lasting.ts Lasting.move fdcd88a0
     src/fs/lasting.ts LastingStorage.change 5820798c
     src/fs/lasting.ts LastingStorage.unmoved 59edc224
*)
EXTENDS Naturals

CONSTANTS Cuts, FixAsk, FixProve, FixInside

VARIABLES s, t, in, gen, conn, a, did, was, folder, peer
vars == <<s, t, in, gen, conn, a, did, was, folder, peer>>

Init == /\ s = "mine" /\ t = "none" /\ in = "none" /\ gen = 0 /\ conn = 0
        /\ a = "send" /\ did = FALSE /\ was = FALSE /\ folder = FALSE /\ peer = FALSE

Disk == <<s, t, in, was>>
Others == <<folder, peer>>
Dead == conn # gen
Ended == {"ok", "EISDIR", "EIO"}

Cut == /\ gen < Cuts /\ a \notin Ended /\ gen' = gen + 1 /\ UNCHANGED <<Disk, conn, a, did, Others>>
Folder == /\ ~folder /\ t = "none" /\ folder' = TRUE /\ t' = "folder"
          /\ UNCHANGED <<s, in, was, gen, conn, a, did, peer>>
Peer == /\ ~peer /\ s = "none" /\ a # "backflight" /\ peer' = TRUE /\ s' = "peer"
        /\ UNCHANGED <<t, in, was, gen, conn, a, did, folder>>

Send == /\ a = "send" /\ a' = "flight" /\ did' = FALSE /\ UNCHANGED <<Disk, gen, conn, Others>>
Do == /\ a = "flight" /\ ~Dead /\ ~did /\ did' = TRUE /\ s' = "none"
      /\ IF t = "folder" THEN in' = "mine" /\ UNCHANGED <<t, was>>
         ELSE t' = "mine" /\ was' = TRUE /\ UNCHANGED in
      /\ UNCHANGED <<gen, conn, a, Others>>
Answer == /\ a = "flight" /\ (did \/ Dead) /\ a' = (IF FixAsk THEN "landed" ELSE "ok")
          /\ UNCHANGED <<Disk, gen, conn, did, Others>>
Landed == /\ a = "landed"
          /\ a' = (IF Dead THEN "cut" ELSE IF t = "folder" /\ in = "mine" THEN "back" ELSE "ok")
          /\ UNCHANGED <<Disk, gen, conn, did, Others>>

Back == /\ a = "back" /\ did' = FALSE
        /\ a' = (IF Dead THEN "cut" ELSE IF s = "none" THEN "backflight" ELSE "EISDIR")
        /\ UNCHANGED <<Disk, gen, conn, Others>>
BackDo == /\ a = "backflight" /\ ~Dead /\ ~did /\ did' = TRUE /\ s' = "mine" /\ in' = "none"
          /\ UNCHANGED <<t, was, gen, conn, a, Others>>
BackAnswer == /\ a = "backflight" /\ (did \/ Dead) /\ a' = (IF FixProve THEN "backlook" ELSE "EISDIR")
              /\ UNCHANGED <<Disk, gen, conn, did, Others>>
BackLook == /\ a = "backlook" /\ a' = (IF Dead THEN "cut" ELSE "EISDIR")
            /\ UNCHANGED <<Disk, gen, conn, did, Others>>

Reopen == /\ a = "cut" /\ a' = "look" /\ conn' = gen /\ UNCHANGED <<Disk, gen, did, Others>>
Look == /\ a = "look"
        /\ a' = (IF Dead THEN "cut" ELSE IF s = "mine" THEN "send"
                 ELSE IF t = "mine" THEN "ok"
                 ELSE IF FixInside /\ s = "none" /\ in = "mine" THEN "back" ELSE "EIO")
        /\ UNCHANGED <<Disk, gen, conn, did, Others>>

Next == Cut \/ Folder \/ Peer \/ Send \/ Do \/ Answer \/ Landed \/ Back \/ BackDo \/ BackAnswer
        \/ BackLook \/ Reopen \/ Look
Steps == Send \/ Do \/ Answer \/ Landed \/ Back \/ BackDo \/ BackAnswer \/ BackLook \/ Reopen \/ Look
Spec == Init /\ [][Next]_vars /\ WF_vars(Steps)

Honest == /\ a = "ok" => was
          /\ a = "EISDIR" => s = "mine" \/ (s = "peer" /\ in = "mine")
Clear == a = "EIO" => s = "peer"
Kept == ("mine" \in {s, t, in}) /\ (peer => s = "peer")
Live == <>(a \in Ended)
NeverBack == ~(a = "EISDIR" /\ s = "mine" /\ gen = 2)
====
