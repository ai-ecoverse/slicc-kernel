---- MODULE StorageCut ----
(* How a kernel on WebKit goes on after the browser's storage process has ended (#3111). Then every
   handle and database that was open is dead, a call under way may have been done or not, and a call
   without a result (move(), removeEntry()) says "done" all the same. Web Locks survive.

   Tab A does one call: a step on the disk, then one metadata transaction, then it answers the
   program. Kind: "save" moves a hidden file H onto F, "remove" removes F, "rename" moves F to G. Tab P
   makes a new file at F as soon as there is none, writes the same metadata row, tells A to forget
   that row (drop), and which files it has open (news). The storage process ends (Cut) up to Cuts times, at any step, and A's tab may end
   (Crash). gen counts the processes. A's connection is to number conn: it is dead if that isn't gen.

   Send, Do    A sends the step (LastingStorage.change, op), and the process does it.
   Answer      A hears "done". That is false if the connection has died, whether Do came before or not.
   Told        A's database hears its close event: some time after the connection died, in no
               promised order with the answers.
   Dropped     WebKit can lose the answers that a dead connection still owes, when the root is opened
               again. So nothing says that Answer and TxAnswer come once the connection is dead (LiveSpec).
               FixDrop: when A knows of the loss (Told), it no longer waits for them (lost, hear).
   Prove       A asks its old root for its own path (still, answers). Only the process that got the
               step can answer that, and a dead connection stays dead. With Trust = "database", A looks
               instead whether its database still seems open; with "answer" it believes the "done". After the
               move of a file, A asks what is at the new name instead (landed). CutLanding covers that
               the file can be in a folder there.
   Reopen      A opens the root and the database again (reopen), forgets what it had cached (FixForget),
               and says hello, so that P tells it again which files it has open (FixHello).
   Look        A looks at the disk (unmoved, unremoved). If nothing is left to do, it goes on. If its own
               file is still there, it sends the step again. A file that is newer than the first
               Send is P's (FixTime): the step was done. FixLook: else it repeats without looking.
   TxSend, TxDo, TxAnswer   the transaction. An abort says that the outcome is unknown.
   TxLook      Each transaction also writes its number into a row of this tab (mark, committed). The number
               is there if the transaction was stored. Repeat = "mark": then it isn't repeated. "rows":
               A repeats it if the row is as before, "blind": always.

   Done: when A answers, its step was done, and its file is where it belongs. Once: no transaction is
   stored twice. Kept: what P made stays. Fresh: once A has reopened, it goes on with no cached row that P
   has changed. Heard: nor without news of P. Live: A answers in the end.

   Left out: a question that never gets an answer while A opens the storage again, or in the minute after
   that: another attempt runs beside it (reopen), or a later question tells that the answer is lost
   (attend). Without the storage for five minutes, the kernel ends. Reading. WebKit asks for the size of a File later and answers 0 if the process has ended, so
   a 0 counts only after an answer as in Prove (file). A move() whose hidden file is only half: the file is filled and flushed before, and
   whole() begins again with a new one if that is cut (again). Several steps at once: the locks and
   gates that order them are held meanwhile. A stream, which can't be written again and fails with EIO.
   The rename of a folder while another tab makes one at its old name: that is EIO too (unclear).
   File times: WebKit has only whole seconds. So if another tab is open and a file is of the second of the
   first Send, A can't tell whose it is: EIO. Pages that write around the kernel.

   Code (compared with this model; `npm run models -- --stamp StorageCut` after comparing again):
     src/fs/lasting.ts LastingStorage.change 5820798c
     src/fs/lasting.ts LastingStorage.step fa352617
     src/fs/lasting.ts LastingStorage.again 9859b675
     src/fs/lasting.ts LastingStorage.file 013d191c
     src/fs/lasting.ts LastingStorage.failed 4c007ace
     src/fs/lasting.ts LastingStorage.still e5c3b3f0
     src/fs/lasting.ts LastingStorage.answers 133223f3
     src/fs/lasting.ts LastingStorage.hear 8c93e8f7
     src/fs/lasting.ts LastingStorage.attend 6090031d
     src/fs/lasting.ts LastingStorage.attempt 32299be8
     src/fs/lasting.ts LastingStorage.lost 2d61be3a
     src/fs/lasting.ts LastingStorage.reopen 390e8ef3
     src/fs/lasting.ts LastingStorage.live f37d4e49
     src/fs/lasting.ts LastingStorage.unmoved cf0812ff
     src/fs/lasting.ts LastingStorage.unremoved 6c234411
     src/fs/lasting-meta.ts LastingDb.mark bef041c0
     src/fs/lasting-meta.ts LastingDb.committed f37167bf
     src/fs/lasting-meta.ts LastingDb.transaction a94c6b66
     src/fs/lasting-meta.ts LastingDb.watched 6d60ed10
     src/fs/lasting-meta.ts repeated 09ecefdf
     src/fs/opfs.ts OpfsFs.reopened 2b2e0854
     src/fs/remote.ts RemoteWatch.greetAgain ed800e59
*)
EXTENDS Naturals

CONSTANTS Cuts, Trust, Repeat, FixLook, FixTime, FixForget, FixHello, FixDrop

VARIABLES kind, gen, conn, told, a, did, f, g, h, row, mark, stored, p, prow, cached, drop, news, spoilt
vars == <<kind, gen, conn, told, a, did, f, g, h, row, mark, stored, p, prow, cached, drop, news, spoilt>>

Ended == {"done", "failed", "crashed"}
Steps == {"send", "flight", "prove", "cut", "look", "tx", "txflight", "txcut", "txlook"}

TypeOK ==
  /\ kind \in {"save", "remove", "rename"} /\ gen \in 0..Cuts /\ conn \in 0..Cuts /\ told \in BOOLEAN
  /\ a \in Steps \cup Ended /\ did \in BOOLEAN
  /\ f \in {"old", "new", "peer", "none"} /\ g \in {"old", "peer", "none"} /\ h \in {"new", "none"}
  /\ row \in {"old", "a", "p"} /\ mark \in BOOLEAN /\ stored \in 0..Cuts + 1
  /\ p \in BOOLEAN /\ prow \in BOOLEAN /\ cached \in {"right", "stale"}
  /\ drop \in {"none", "sent", "lost"} /\ news \in {"none", "sent", "heard", "lost"} /\ spoilt \in BOOLEAN

Init ==
  /\ kind \in {"save", "remove", "rename"} /\ gen = 0 /\ conn = 0 /\ told = FALSE
  /\ a = "send" /\ did = FALSE /\ f = "old" /\ g = "none" /\ h = (IF kind = "save" THEN "new" ELSE "none")
  /\ row = "old" /\ mark = FALSE /\ stored = 0
  /\ p = FALSE /\ prow = FALSE /\ cached = "right" /\ drop = "none" /\ news = "none" /\ spoilt = FALSE

Link == <<gen, conn, told>>
Disk == <<f, g, h, spoilt>>
Meta == <<row, mark, stored>>
Peer == <<p, prow, cached, drop, news>>
Alive == a \notin Ended
Dead == conn # gen

Cut == /\ gen < Cuts /\ gen' = gen + 1
       /\ news' = (IF news = "sent" THEN "lost" ELSE news)
       /\ drop' = (IF drop = "sent" THEN "lost" ELSE drop)
       /\ UNCHANGED <<kind, conn, told, a, did, Disk, Meta, p, prow, cached>>
Told == /\ Alive /\ Dead /\ ~told /\ told' = TRUE
        /\ UNCHANGED <<kind, gen, conn, a, did, Disk, Meta, Peer>>
Crash == /\ Alive /\ a' = "crashed"
         /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>

Send == /\ a = "send" /\ a' = "flight" /\ did' = FALSE
        /\ UNCHANGED <<kind, Link, Disk, Meta, Peer>>
Do == /\ a = "flight" /\ ~Dead /\ ~did /\ did' = TRUE
      /\ CASE kind = "save" -> h = "new" /\ h' = "none" /\ f' = "new" /\ UNCHANGED <<g, spoilt>>
           [] kind = "remove" -> f # "none" /\ f' = "none" /\ spoilt' = (spoilt \/ f = "peer") /\ UNCHANGED <<g, h>>
           [] kind = "rename" -> f # "none" /\ g' = f /\ f' = "none" /\ spoilt' = (spoilt \/ f = "peer") /\ UNCHANGED h
      /\ UNCHANGED <<kind, Link, a, Meta, Peer>>
Refused == /\ a = "flight" /\ ~Dead /\ ~did /\ (IF kind = "save" THEN h ELSE f) = "none" /\ a' = "failed"
           /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>
Answer == /\ a = "flight" /\ (did \/ Dead) /\ a' = "prove"
          /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>
Dropped == /\ FixDrop /\ a = "flight" /\ Dead /\ told /\ a' = "cut"
           /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>
Proved == CASE Trust = "root" -> ~Dead [] Trust = "database" -> ~told [] OTHER -> TRUE
Prove == /\ a = "prove" /\ a' = (IF Proved THEN "tx" ELSE "cut")
         /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>

Reopens(to) ==
  /\ conn' = gen /\ told' = FALSE /\ a' = to
  /\ cached' = (IF FixForget THEN "right" ELSE cached)
  /\ news' = (IF FixHello /\ news = "lost" THEN "sent" ELSE news)
  /\ UNCHANGED <<kind, gen, did, Disk, Meta, p, prow, drop>>
Reopen == a = "cut" /\ Reopens(IF FixLook THEN "look" ELSE "send")

Mine == IF kind = "save" THEN h = "new" ELSE f = "old"
Theirs == kind # "save" /\ f = "peer"
Look == /\ a = "look"
        /\ a' = (IF Dead THEN "cut" ELSE IF Mine \/ (Theirs /\ ~FixTime) THEN "send" ELSE "tx")
        /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>

TxSend == /\ a = "tx" /\ a' = "txflight" /\ did' = FALSE
          /\ UNCHANGED <<kind, Link, Disk, Meta, Peer>>
TxDo == /\ a = "txflight" /\ ~Dead /\ ~did /\ did' = TRUE
        /\ row' = "a" /\ mark' = TRUE /\ stored' = stored + 1
        /\ UNCHANGED <<kind, Link, a, Disk, Peer>>
TxAnswer == /\ a = "txflight" /\ (did \/ Dead) /\ a' = (IF Dead THEN "txcut" ELSE "done")
            /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>
TxDropped == /\ FixDrop /\ a = "txflight" /\ Dead /\ told /\ a' = "txcut"
             /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>
TxReopen == a = "txcut" /\ Reopens("txlook")
Stored == CASE Repeat = "mark" -> mark [] Repeat = "rows" -> row # "old" [] OTHER -> FALSE
TxLook == /\ a = "txlook" /\ a' = (IF Dead THEN "txcut" ELSE IF Stored THEN "done" ELSE "tx")
          /\ UNCHANGED <<kind, Link, did, Disk, Meta, Peer>>

PMake == /\ ~p /\ f = "none" /\ f' = "peer" /\ p' = TRUE
         /\ UNCHANGED <<kind, Link, a, did, g, h, spoilt, Meta, prow, cached, drop, news>>
PRow == /\ ~prow /\ prow' = TRUE /\ row' = "p" /\ cached' = "stale" /\ drop' = "sent" /\ news' = "sent"
        /\ UNCHANGED <<kind, Link, a, did, Disk, mark, stored, p>>
Hear == /\ Alive /\ news = "sent" /\ news' = "heard"
        /\ UNCHANGED <<kind, Link, a, did, Disk, Meta, p, prow, cached, drop>>
Forget == /\ Alive /\ drop = "sent" /\ drop' = "none" /\ cached' = "right"
          /\ UNCHANGED <<kind, Link, a, did, Disk, Meta, p, prow, news>>

Next == Cut \/ Told \/ Crash \/ Send \/ Do \/ Refused \/ Answer \/ Dropped \/ TxDropped \/ Prove \/ Reopen \/ Look
        \/ TxSend \/ TxDo \/ TxAnswer \/ TxReopen \/ TxLook \/ PMake \/ PRow \/ Hear \/ Forget
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Send) /\ WF_vars(Do) /\ WF_vars(Refused) /\ WF_vars(~Dead /\ Answer)
            /\ WF_vars(Told) /\ WF_vars(Dropped) /\ WF_vars(TxDropped) /\ WF_vars(Prove)
            /\ WF_vars(Reopen) /\ WF_vars(Look) /\ WF_vars(TxSend) /\ WF_vars(TxDo) /\ WF_vars(~Dead /\ TxAnswer)
            /\ WF_vars(TxReopen) /\ WF_vars(TxLook)

Placed == CASE kind = "save" -> f = "new" [] kind = "remove" -> f # "old" [] OTHER -> g = "old" /\ f # "old"
Done == (a = "done") => (Placed /\ stored > 0)
Fails == a # "failed"
Once == stored <= 1
Kept == ~spoilt
Fresh == (cached = "stale" /\ drop # "sent") => Dead
Heard == (news = "lost") => Dead
Live == <>(a \in Ended)
NeverDone == a # "done"
NeverTwice == ~(a = "done" /\ gen = 2 /\ conn = 2)
NeverFalse == ~(a = "prove" /\ ~did /\ ~told)
NeverTheirs == ~(a = "tx" /\ Theirs /\ gen > 0)
====
