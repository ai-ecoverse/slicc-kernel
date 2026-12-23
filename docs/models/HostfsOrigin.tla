---- MODULE HostfsOrigin ----
(* Who mounted one host folder, kept across reloads, with two tabs on one root.
   A tab has one mount of the folder at a time: MountTable.exclusive refuses a second one with
   EBUSY before its Keep or Restore, and holds the folder until a mount that fails has ended its
   token. Each write to the kernel's database is one transaction: Keep stores a record and, for the
   page, clears a stored no and ends the folder's other tokens; StoreNo and Drop are one write each. A tab can crash between any
   two steps. Its mount is gone then, and what it wrote stays.
   New starts a mount with a fresh token, Restore one with a token the page kept. The hook is
   asked in "asking" and answers with Grant or Refuse. A hook that fails is a Grant here: the
   folder is mounted without its files and keeps its token. A refusal stores a no when the page
   mounted the folder, then ends the token. Unmount ends it too. Unknown asks about a folder
   without a record and waits for an Answer: a yes changes nothing here, since the page then
   starts a New mount. Restore reads the record and Check the stored no, so another tab can
   unmount or refuse in between: the mount then goes on with a token that no later restore takes.
   born is who really made a token, kept the tokens with a stored record and dead those that
   an unmount or a later mount by the page has ended. revived, nagged and half note a restore of a dead token, a question after
   a no, and a page's token that ended before its no was stored. Not modelled: other folders,
   a mount that fails for another reason, which drops a fresh token and keeps a restored one,
   a database that fails, which refuses the mount, and fstab, which has no token.

   Code:
     src/mount/hostfs-origins.ts HostfsOrigins.record 4316a65b
     src/mount/hostfs-origins.ts HostfsOrigins.restore cb235be0
     src/mount/hostfs-origins.ts HostfsOrigins.unknown a423fac2
     src/mount/hostfs-origins.ts HostfsOrigins.refused fd414ad7
     src/mount/hostfs-origins.ts HostfsOrigins.failed 290358ea
     src/mount/hostfs-origins.ts HostfsOrigins.forget 4f2148e0
     src/mount/hostfs-records.ts openRecords d252f308
     src/mount/mount-fs.ts MountTable.exclusive 9328f8ea
     src/launcher.ts Launcher.attachHostfs dd25949a
     src/launcher.ts Launcher.refusedLater 7049b4fe
     src/launcher.ts Launcher.unmountFor 7bc73703
*)
CONSTANTS Tabs, Tokens, FixKeep, FixLost, FixDrop, FixNo, FixAsk, FixReplace
VARIABLES rec, no, pc, tok, shown, said, born, kept, dead, revived, nagged, half
vars == <<rec, no, pc, tok, shown, said, born, kept, dead, revived, nagged, half>>
Kinds == {"page", "process"}
None == "none"
Idle(w) == /\ pc' = [pc EXCEPT ![w] = "idle"] /\ tok' = [tok EXCEPT ![w] = None]
           /\ shown' = [shown EXCEPT ![w] = None] /\ said' = [said EXCEPT ![w] = FALSE]
Init == /\ rec = [t \in Tokens |-> None] /\ no = FALSE
        /\ pc = [w \in Tabs |-> "idle"] /\ tok = [w \in Tabs |-> None]
        /\ shown = [w \in Tabs |-> None] /\ said = [w \in Tabs |-> FALSE]
        /\ born = [t \in Tokens |-> None] /\ kept = {} /\ dead = {}
        /\ revived = FALSE /\ nagged = FALSE /\ half = FALSE
New(w, t, k) == /\ pc[w] = "idle" /\ born[t] = None
                /\ born' = [born EXCEPT ![t] = k] /\ tok' = [tok EXCEPT ![w] = t]
                /\ shown' = [shown EXCEPT ![w] = k]
                /\ pc' = [pc EXCEPT ![w] = IF FixKeep THEN "keeping" ELSE "asking"]
                /\ UNCHANGED <<rec, no, said, kept, dead, revived, nagged, half>>
Keep(w) == /\ pc[w] = "keeping"
           /\ LET page == shown[w] = "page"
              IN /\ rec' = [t \in Tokens |-> IF t = tok[w] THEN shown[w]
                                           ELSE IF page /\ FixReplace THEN None ELSE rec[t]]
                 /\ no' = (no /\ ~page) /\ dead' = IF page THEN dead \cup kept ELSE dead
           /\ kept' = kept \cup {tok[w]}
           /\ pc' = [pc EXCEPT ![w] = "asking"]
           /\ UNCHANGED <<tok, shown, said, born, revived, nagged, half>>
Restore(w, t) == /\ pc[w] = "idle" /\ t \in kept
                 /\ rec[t] # None \/ ~FixLost
                 /\ tok' = [tok EXCEPT ![w] = t] /\ pc' = [pc EXCEPT ![w] = "checking"]
                 /\ shown' = [shown EXCEPT ![w] = IF rec[t] = None THEN "page" ELSE rec[t]]
                 /\ revived' = (revived \/ (FixLost /\ t \in dead))
                 /\ UNCHANGED <<rec, no, said, born, kept, dead, nagged, half>>
Check(w) == /\ pc[w] = "checking"
            /\ IF no THEN Idle(w) ELSE /\ pc' = [pc EXCEPT ![w] = "asking"]
                                      /\ UNCHANGED <<tok, shown, said>>
            /\ UNCHANGED <<rec, no, born, kept, dead, revived, nagged, half>>
Grant(w) == /\ pc[w] = "asking" /\ pc' = [pc EXCEPT ![w] = "mounted"]
            /\ UNCHANGED <<rec, no, tok, shown, said, born, kept, dead, revived, nagged, half>>
Refuse(w) == /\ pc[w] \in {"asking", "mounted"}
             /\ pc' = [pc EXCEPT ![w] = IF shown[w] = "page" /\ FixNo THEN "storing" ELSE "ending"]
             /\ UNCHANGED <<rec, no, tok, shown, said, born, kept, dead, revived, nagged, half>>
StoreNo(w) == /\ pc[w] = "storing" /\ no' = TRUE /\ said' = [said EXCEPT ![w] = TRUE]
              /\ pc' = [pc EXCEPT ![w] = "ending"]
              /\ UNCHANGED <<rec, tok, shown, born, kept, dead, revived, nagged, half>>
End(w) == /\ pc[w] = "ending" /\ rec' = [rec EXCEPT ![tok[w]] = None]
          /\ half' = (half \/ (shown[w] = "page" /\ ~said[w])) /\ Idle(w)
          /\ UNCHANGED <<no, born, kept, dead, revived, nagged>>
Unmount(w) == /\ pc[w] = "mounted" /\ pc' = [pc EXCEPT ![w] = "dropping"]
              /\ UNCHANGED <<rec, no, tok, shown, said, born, kept, dead, revived, nagged, half>>
Drop(w) == /\ pc[w] = "dropping"
           /\ rec' = IF FixDrop THEN [rec EXCEPT ![tok[w]] = None] ELSE rec
           /\ dead' = dead \cup {tok[w]} /\ Idle(w)
           /\ UNCHANGED <<no, born, kept, revived, nagged, half>>
Unknown(w) == /\ pc[w] = "idle" /\ (~no \/ ~FixAsk) /\ nagged' = (nagged \/ no)
              /\ pc' = [pc EXCEPT ![w] = "wondering"]
              /\ UNCHANGED <<rec, no, tok, shown, said, born, kept, dead, revived, half>>
Answer(w) == /\ pc[w] = "wondering" /\ no' \in {no, TRUE} /\ Idle(w)
             /\ UNCHANGED <<rec, born, kept, dead, revived, nagged, half>>
Crash(w) == /\ pc[w] # "idle" /\ Idle(w)
            /\ UNCHANGED <<rec, no, born, kept, dead, revived, nagged, half>>
Next == \E w \in Tabs : \/ \E t \in Tokens : Restore(w, t) \/ \E k \in Kinds : New(w, t, k)
                        \/ Keep(w) \/ Check(w) \/ Answer(w) \/ Grant(w) \/ Refuse(w) \/ StoreNo(w) \/ End(w)
                        \/ Unmount(w) \/ Drop(w) \/ Unknown(w) \/ Crash(w)
Spec == Init /\ [][Next]_vars
TypeOK == /\ rec \in [Tokens -> Kinds \cup {None}] /\ no \in BOOLEAN
          /\ kept \subseteq Tokens /\ dead \subseteq Tokens /\ said \in [Tabs -> BOOLEAN]
          /\ pc \in [Tabs -> {"idle", "keeping", "checking", "asking", "mounted",
                             "storing", "ending", "dropping", "wondering"}]
Truth == \A w \in Tabs : shown[w] # None => shown[w] = born[tok[w]]
Kept == \A w \in Tabs : pc[w] \in {"asking", "mounted"} => tok[w] \in kept
Gone == ~revived
Quiet == ~nagged
Whole == ~half
====
