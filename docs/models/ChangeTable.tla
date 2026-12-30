---- MODULE ChangeTable ----
(* PARKED DRAFT. Nothing in the kernel uses the table yet.

   What it does. If a second tab runs a kernel on the same root, a read by a user or a connection with a
   list asks the metadata store once more after its last byte: is this still the file that was checked?
   The table answers most of these questions without the store. In every other case the read asks as today.
     src/fs/change-table.ts                    the table
     test/integration/change-table.test.mjs    its rows, on a fake OPFS in Node

   What was measured, in Chrome 159, with a test program and an earlier form of the entry, without the check
   word. Neither the kernel nor change-table.ts was measured in a browser.
   - 9.7 million reads did without the question, none of them wrong. Two wrong orders of the steps, as a
     control, failed thousands of times.
   - A look takes about 2 to 5 microseconds, a new entry about 8, up to 26 under load. In a private window a
     look takes 0.2 to 2 ms, so the table stays off there.
   - A question to the store takes 0.4 to 0.9 ms. With two tabs the questions add 1.6 s to the 11.7 s of rg
     over 3,000 files, and 0.5 s to the 4.6 s of a node program with 600 modules. The table can't save more.

   What is missing.
   - Hooks for reads: OpfsFs.sameWhile. The cache in meta.ts has to note under which table it read a record;
     without that the first read of a file saves nothing.
   - Hooks for changes: a mark around each whole operation that creates, moves or removes a file, from before
     the browser is asked until the record is stored. It must end when an attempt fails, and stay while a
     record that couldn't be stored is kept in memory. In opfs.ts: creating, removePhysical and its callers,
     handFile, moved and its callers, copy, copyBytes, duplicate, privateCopied, removeCopied, rollBack,
     finishArrival, finishFolder. In rename-cleanup.ts: removeChecked. In meta.ts: the writing transactions,
     where a row changes in what sameFile compares. Writes that change only bytes need no mark.
   - The greeting in remote.ts has to say that a tab has the table. On WebKit the table has to be off.
   - The clean-up by a tab that is already open. A tab that ends in the middle of a change, for example on a
     reload during an install, leaves its mark, and until it is cleared every read asks the store. Only a
     tab that knows that all work of the ended one is finished may clear it. Today nothing knows that:
     renames are finished one by one, and creations and removals aren't tracked.
   - The late record. The lock of an ended tab can be free before all its work has landed. If one of its
     records is stored after the mark was cleared, the question would see it, but the table wouldn't.
     Whether that can happen isn't measured, and this model leaves it out.

   When it would pay: for an embedder that runs several kernels on one root, in several tabs, with users or
   lists, and programs that read many small files. With one kernel that all tabs share over ports, the
   question is never asked.

   THE MODEL. A read by a user asks the metadata store once more after its last byte, if a second tab is open
   (CheckedFile, readAs). This is a cheaper way to know that nothing has changed: a small file in OPFS that
   every tab keeps open in shared mode. Each tab has an entry there: a number, and a mark that counts the
   changes it is making. A look at the table costs microseconds. The hooks in opfs.ts are still to come.

   There is one name N. at is the file there: "mine", which the user may read, "closed", which it may not,
   or none. row is the record of N in the store.

   Two tabs change N, in turns (turn), at most Changes times. Each can change another name meanwhile
   (Beside, Besides): the mark goes down only by the change that ends (FixCount). The record that handFile()
   writes before a move is left out, so that the table has to do without its help.
   Mark     the tab writes its mark, before anything else (FixFirst).
   Send     it asks the browser for the native move or removal. Land: the browser does it. The two go through
            different processes, and the tab can end in between.
   Store    the record follows. Set: a change of mode or owner is this step alone.
   Keep     the record couldn't be stored. The tab keeps it in memory and stores it later (StoreKept). Its mark
            stays until then (FixKept), and other tabs can change N meanwhile.
   Clear    the number goes up again and the mark is taken away (FixTwo: a number that only goes up once,
            before the move, isn't enough).
            A look can meet a write and see only the new number or only the new mark. So an entry has a
            third word that fits only both, and a look that finds it wrong asks the store (FixCheck). A tab
            goes on only when its write has returned (Written).
   Die      a tab ends at any step. Its mark stays. Finish: another tab makes the record fit the file, and
            only then takes the mark away (FixFinish), and the number goes up, never back (FixUp).
            A tab that is late to take the mark away (LateClear) does it only if the entry has the number that
            it noted: another tab may have done it, and a new tab may have ended in the same place (FixNoted).
            FixLanded: by then the browser has done what the ended tab asked for.
   FixOrder: who can see what a move did, sees the entry that was written before it. Chrome doesn't promise
            it. It was measured: 9.7 million reads in Chrome 159, none wrong.

   A tab with an older kernel has no entry (Old). It opens (opening), and the reader's tab hears of it
   (known). An older kernel waits for that before it changes anything, but at most 10 seconds (FixOld).

   The reader reads N up to Reads times.
   First    the first look. If anyone has a mark, or an older tab is known, it asks the store (FixBusy).
   Rights   the record that it knows from before may be old, because messages between tabs are late. It
            counts only if it was read under the table of the first look; else it is read now (FixKnown).
   Bytes    what is at N.
   Second   the second look, after the last byte (FixSecond, FixAfter). If the table is as it was and no
            older tab is known by now (FixOldAgain), the bytes are handed out without a question. Else it
            asks the store.
   Asked    CheckedFile shows that this is right, so here it is one step without a result.

   NotRead: what is closed isn't handed out without a question.
   Skips, SkipsAfter, Finishes: Broken configurations show that a read does without the question, also after
   a change, and after another tab has finished a change of one that ended.

   Limits, each with a Broken configuration that shows it:
   Old      an older kernel that opens while the reader's tab hangs for more than 10 seconds changes files
            unseen. CheckedFile leaves such tabs out as well.
   Landing  a move that the browser does only after another tab has finished the change of an ended tab.
            By reading CheckedFile, the question has the same limit; not forced.

   Left out: a tab that can't open the table, or gets fewer bytes than it asked for, asks the store; so does
   one for which a look is slow, as in a private window. Chrome refuses to remove or replace the table while
   a tab has it open. After a crash of the browser the table can be older than the files: no tab is left that
   knows a record from before, and the changes that were not finished are found by their intents, as now.
   Links and folders are as in CheckedFile.

   Code (compared with this model; `npm run models -- --stamp ChangeTable` after comparing again):
     src/fs/change-table.ts ChangeTable.open a16e2757
     src/fs/change-table.ts ChangeTable.look 6bd8669e
     src/fs/change-table.ts ChangeTable.same 03b04f4a
     src/fs/change-table.ts ChangeTable.put a00c3bdf
     src/fs/change-table.ts ChangeTable.clear d3f54979
     src/fs/change-table.ts ChangeTable.unowned c64283c4
*)

EXTENDS Naturals

CONSTANTS Changes, Reads, FixFirst, FixTwo, FixCheck, FixOrder, FixFinish, FixUp, FixLanded, FixOld, FixOldAgain,
          FixBusy, FixCount, FixKept, FixNoted, FixKnown, FixSecond, FixAfter, FixMode

VARIABLES at, row, turn, step, goal, flight, entry, shown, left, old, finishing, finished,
          pc, first, mem, got, reads, skipped, extra, noted
vars == <<at, row, turn, step, goal, flight, entry, shown, left, old, finishing, finished,
          pc, first, mem, got, reads, skipped, extra, noted>>

Tabs == {"b", "c"}
Files == {"mine", "closed", "none"}
Goals == Files \cup {"mode"}
Other(t) == IF t = "b" THEN "c" ELSE "b"
Torn == [n |-> 98, busy |-> 1]
None == [of |-> "no", e |-> Torn]
Zero == [n |-> 0, busy |-> 0]
Start == [t \in Tabs |-> Zero]
Never == [t \in Tabs |-> [n |-> 99, busy |-> 1]]

TypeOK ==
  /\ at \in Files /\ row \in Files /\ turn \in Tabs \cup {"free"} /\ flight \in Files \cup {"no"}
  /\ step \in [Tabs -> {"idle", "marked", "sent", "landed", "kept", "stored", "dead"}]
  /\ goal \in [Tabs -> Goals \cup {"none"}] /\ left \in 0..Changes
  /\ old \in {"no", "opening", "known"} /\ finishing \in Tabs \cup {"no"} /\ finished \in BOOLEAN
  /\ pc \in {"first", "rights", "early", "bytes", "second", "ask", "handed", "end"}
  /\ got \in Files /\ reads \in 0..Reads /\ skipped \in BOOLEAN
  /\ extra \in [Tabs -> {"none", "now", "over"}]

Init ==
  /\ at \in Files /\ row = at /\ turn = "free" /\ step = [t \in Tabs |-> "idle"]
  /\ goal = [t \in Tabs |-> "none"] /\ flight = "no" /\ entry = Start /\ shown = Start
  /\ left = Changes /\ old = "no" /\ finishing = "no" /\ finished = FALSE
  /\ pc = "first" /\ first = Never /\ mem \in {[of |-> at, under |-> Start], [of |-> at, under |-> Never]}
  /\ got = "none" /\ reads = Reads /\ skipped = FALSE
  /\ extra = [t \in Tabs |-> "none"] /\ noted = None

Reader == <<pc, first, mem, got, reads, skipped>>
Rest == <<pc, first, mem, got, reads, skipped, extra, noted>>
More(t) == [n |-> entry[t].n, busy |-> IF FixCount THEN entry[t].busy + 1 ELSE 1]
Less(t) == [n |-> entry[t].n + 1, busy |-> IF FixCount THEN entry[t].busy - 1 ELSE 0]
Goes(t, to) == step' = [step EXCEPT ![t] = to]
Writes(t, e) == /\ entry' = [entry EXCEPT ![t] = e]
                /\ IF ~FixOrder THEN shown' = shown
                   ELSE \E half \in {e} \cup IF FixCheck THEN {Torn}
                                             ELSE {[e EXCEPT !.n = entry[t].n], [e EXCEPT !.busy = entry[t].busy]} :
                          shown' = [shown EXCEPT ![t] = half]
Written(t) == FixOrder => shown[t] = entry[t]
Quiet == UNCHANGED <<entry, shown>>

Mark(t) ==
  /\ Written(t)
  /\ step[t] = "idle" /\ left > 0 /\ left' = left - 1 /\ turn = "free" /\ turn' = t
  /\ \E g \in Goals :
       /\ g = "mode" => at = "mine"
       /\ g \in Files => g # at
       /\ goal' = [goal EXCEPT ![t] = g] 
       /\ IF ~FixFirst \/ (~FixMode /\ g = "mode") THEN Quiet
          ELSE IF FixTwo THEN Writes(t, More(t))
          ELSE Writes(t, [n |-> entry[t].n + 1, busy |-> entry[t].busy])
  /\ Goes(t, "marked") /\ UNCHANGED <<at, row, flight, old, finishing, finished>> /\ UNCHANGED Rest
Send(t) ==
  /\ Written(t)
  /\ step[t] = "marked" /\ goal[t] \in Files /\ flight = "no" /\ flight' = goal[t] /\ Goes(t, "sent")
  /\ UNCHANGED <<at, row, turn, goal, left, old, finishing, finished>> /\ Quiet /\ UNCHANGED Rest
Land ==
  /\ flight # "no" /\ at' = flight /\ flight' = "no"
  /\ step' = [t \in Tabs |-> IF step[t] = "sent" THEN "landed" ELSE step[t]]
  /\ UNCHANGED <<row, turn, goal, left, old, finishing, finished>> /\ Quiet /\ UNCHANGED Rest
Store(t) ==
  /\ Written(t)
  /\ step[t] = "landed" /\ row' = goal[t] /\ Goes(t, "stored")
  /\ UNCHANGED <<at, turn, goal, flight, left, old, finishing, finished>> /\ Quiet /\ UNCHANGED Rest
Keep(t) ==
  /\ Written(t)
  /\ step[t] = "landed" /\ Goes(t, "kept") /\ turn' = "free"
  /\ IF FixKept THEN Quiet ELSE Writes(t, Less(t))
  /\ UNCHANGED <<at, row, goal, flight, left, old, finishing, finished>> /\ UNCHANGED Rest
StoreKept(t) ==
  /\ Written(t)
  /\ step[t] = "kept" /\ turn = "free" /\ turn' = t /\ row' = at /\ flight = "no"
  /\ IF FixKept THEN Goes(t, "stored") /\ Quiet ELSE Goes(t, "stored") /\ Writes(t, More(t))
  /\ UNCHANGED <<at, goal, flight, left, old, finishing, finished>> /\ UNCHANGED Rest
Set(t) ==
  /\ Written(t)
  /\ step[t] = "marked" /\ goal[t] = "mode" /\ Goes(t, "stored")
  /\ IF at = "mine" THEN at' = "closed" /\ row' = "closed" ELSE UNCHANGED <<at, row>>
  /\ UNCHANGED <<turn, goal, flight, left, old, finishing, finished>> /\ Quiet /\ UNCHANGED Rest
Clear(t) ==
  /\ Written(t)
  /\ step[t] = "stored" /\ Goes(t, "idle") /\ turn' = "free"
  /\ IF ~FixTwo \/ (~FixMode /\ goal[t] = "mode") THEN Quiet
     ELSE Writes(t, Less(t))
  /\ UNCHANGED <<at, row, goal, flight, left, old, finishing, finished>> /\ UNCHANGED Rest

Beside(t) ==
  /\ Written(t)
  /\ step[t] # "dead" /\ extra[t] = "none" /\ extra' = [extra EXCEPT ![t] = "now"] /\ Writes(t, More(t))
  /\ UNCHANGED <<at, row, turn, step, goal, flight, left, old, finishing, finished, noted>> /\ UNCHANGED Reader
Besides(t) ==
  /\ Written(t)
  /\ step[t] # "dead" /\ extra[t] = "now" /\ extra' = [extra EXCEPT ![t] = "over"] /\ Writes(t, Less(t))
  /\ UNCHANGED <<at, row, turn, step, goal, flight, left, old, finishing, finished, noted>> /\ UNCHANGED Reader

Die(t) ==
  /\ step[t] \notin {"idle", "dead"} /\ step[Other(t)] # "dead" /\ Goes(t, "dead")
  /\ turn' = "free" /\ UNCHANGED <<at, row, goal, flight, left, old, finishing, finished>> /\ Quiet
  /\ noted' = IF noted = None THEN [of |-> t, e |-> entry[t]] ELSE noted
  /\ extra' = [extra EXCEPT ![t] = "over"] /\ UNCHANGED Reader
Finish(t) ==
  /\ Written(t) /\ Written(Other(t)) /\ step[t] = "dead" /\ step[Other(t)] = "idle" /\ turn = "free" /\ finishing = "no"
  /\ FixLanded => flight = "no"
  /\ turn' = Other(t) /\ finishing' = t
  /\ row' = IF FixFinish THEN at ELSE row
  /\ IF FixFinish THEN Quiet ELSE Writes(t, [n |-> entry[t].n + 1, busy |-> 0])
  /\ UNCHANGED <<at, step, goal, flight, left, old, finished>> /\ UNCHANGED Rest
Finished(t) ==
  /\ finishing = t /\ finishing' = "no" /\ turn' = "free" /\ finished' = TRUE /\ Goes(t, "idle")
  /\ row' = at
  /\ IF FixFinish THEN Writes(t, [n |-> IF FixUp THEN entry[t].n + 1 ELSE 0, busy |-> 0]) ELSE Quiet
  /\ UNCHANGED <<at, goal, flight, left, old>> /\ UNCHANGED Rest
LateClear(t) ==
  /\ ~FixNoted /\ noted.of = t /\ finished /\ step[t] = "dead" /\ finishing = "no" /\ Written(t)
  /\ Writes(t, [n |-> entry[t].n + 1, busy |-> 0])
  /\ UNCHANGED <<at, row, turn, step, goal, flight, left, old, finishing, finished>> /\ UNCHANGED Rest
Show(t) ==
  /\ shown[t] # entry[t] /\ shown' = [shown EXCEPT ![t] = entry[t]]
  /\ UNCHANGED <<at, row, turn, step, goal, flight, entry, left, old, finishing, finished>>
  /\ UNCHANGED Rest

OldOpens ==
  /\ old = "no" /\ old' = "opening"
  /\ UNCHANGED <<at, row, turn, step, goal, flight, left, finishing, finished>> /\ Quiet /\ UNCHANGED Rest
OldKnown ==
  /\ old = "opening" /\ old' = "known"
  /\ UNCHANGED <<at, row, turn, step, goal, flight, left, finishing, finished>> /\ Quiet /\ UNCHANGED Rest
OldMoves ==
  /\ old = "known" \/ (~FixOld /\ old = "opening")
  /\ turn = "free" /\ flight = "no" /\ left > 0 /\ left' = left - 1
  /\ \E f \in Files : f # at /\ at' = f /\ row' = f
  /\ UNCHANGED <<turn, step, goal, flight, old, finishing, finished>> /\ Quiet /\ UNCHANGED Rest

Mover == <<at, row, turn, step, goal, flight, entry, shown, left, old, finishing, finished, extra, noted>>
Marked(table) == \E t \in Tabs : table[t].busy > 0

First ==
  /\ pc = "first" /\ reads > 0 /\ first' = shown /\ reads' = reads - 1
  /\ pc' = IF old = "known" \/ (FixBusy /\ Marked(shown)) THEN "ask" ELSE "rights"
  /\ UNCHANGED <<mem, got, skipped>> /\ UNCHANGED Mover
Rights ==
  /\ pc = "rights"
  /\ mem' = IF FixKnown /\ mem.under # first THEN [of |-> row, under |-> first] ELSE mem
  /\ pc' = IF mem'.of = "closed" THEN "ask" ELSE IF FixAfter THEN "bytes" ELSE "early"
  /\ UNCHANGED <<first, got, reads, skipped>> /\ UNCHANGED Mover
Same == (FixOldAgain => old # "known") /\ (FixSecond => shown = first)
Early ==
  /\ pc = "early" /\ pc' = (IF Same THEN "bytes" ELSE "ask")
  /\ UNCHANGED <<first, mem, got, reads, skipped>> /\ UNCHANGED Mover
Bytes ==
  /\ pc = "bytes" /\ got' = at /\ pc' = (IF FixAfter THEN "second" ELSE "handed")
  /\ UNCHANGED <<first, mem, reads, skipped>> /\ UNCHANGED Mover
Second ==
  /\ pc = "second" /\ pc' = (IF Same THEN "handed" ELSE "ask")
  /\ UNCHANGED <<first, mem, got, reads, skipped>> /\ UNCHANGED Mover
Handed ==
  /\ pc = "handed" /\ pc' = "first" /\ skipped' = TRUE
  /\ UNCHANGED <<first, mem, got, reads>> /\ UNCHANGED Mover
Asked ==
  /\ pc = "ask" /\ pc' = "first"
  /\ UNCHANGED <<first, mem, got, reads, skipped>> /\ UNCHANGED Mover

Next == \/ \E t \in Tabs : Mark(t) \/ Send(t) \/ Store(t) \/ Keep(t) \/ StoreKept(t) \/ LateClear(t) \/ Set(t) \/ Clear(t) \/ Die(t)
                           \/ Beside(t) \/ Besides(t)
                           \/ Finish(t) \/ Finished(t) \/ Show(t)
        \/ Land \/ OldOpens \/ OldKnown \/ OldMoves
        \/ First \/ Rights \/ Early \/ Bytes \/ Second \/ Handed \/ Asked
Spec == Init /\ [][Next]_vars

NotRead == pc = "handed" => got # "closed"
Skips == ~(pc = "handed" /\ got = "mine")
SkipsAfter == ~(pc = "handed" /\ got = "mine" /\ first["b"].n > 0 /\ first["c"].n > 0)
Finishes == ~(pc = "handed" /\ got = "mine" /\ finished)
====
