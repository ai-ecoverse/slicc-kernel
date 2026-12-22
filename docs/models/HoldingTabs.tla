---- MODULE HoldingTabs ----
(* With holdFiles, a kernel tab on Chrome keeps an access handle open on each file a program has
   open for writing (#2675, #2676), but only while every kernel tab on the root holds too: a page
   that runs an older bios, or a kernel started without the option, doesn't use requestRelease,
   and a hold it meets makes its installer's write fail.

   K is a kernel tab started with holdFiles. Its descriptor d1 is open on the file at name F from
   the start; d2 opens later. N is a kernel tab that doesn't hold: with NAtStart it runs from the
   start, with NAppears it starts while d1 is open, and with NLeaves it may close again. Its page
   (an older installer) replaces the file at F without asking, and Chrome refuses that while any
   handle is open on the file.

   Marker says what makes a tab look like it holds: "option" (the #holds: marker, taken only by a
   kernel started with holdFiles), "version" (a marker every new worker takes) or "release" (the
   #release: marker 1.207.0 already takes). Unless it is "option", N looks like it holds.

   Steps:
     Open(d)   opens d on the file at F. FixAllHold: it holds only while no live tab looks like it
               doesn't hold (RemoteWatch.holdsAllowed queries the tab locks and their markers).
     Hello     K handles N's hello. FixDrop: if N doesn't look like it holds, K lets go of every
               hold (RemoteWatch.greetedHolds, HeldFiles.drop), and those descriptors stay
               without one until they close.
     Leave     N closes.
     Rehold(d) without FixNoRehold, a descriptor that lost its hold takes one again when it may.
     Write(d)  lands in the file d holds, or else in the file at F.
     Replace   N's page replaces the file at F; refused while a handle is open on that file.

   HeldOwn: a held handle is always on the file its descriptor opened. OlderNotRefused: once K has
   handled N's hello, N's page is never refused. The window before that is the documented limit.

   Code (compared with this model; `npm run models -- --stamp HoldingTabs` after comparing again):
     src/fs/remote.ts RemoteWatch.marked 5e12de23
     src/fs/remote.ts RemoteWatch.nonHolders e0cb6ba0
     src/fs/remote.ts RemoteWatch.holdsAllowed f4b93044
     src/fs/remote.ts RemoteWatch.greetedHolds b0f20bc6
     src/fs/opfs.ts OpfsFs.holdWrite 502e8274
     src/fs/held-files.ts HeldFiles.drop f422853a
     src/fs/held-files.ts HeldFiles.hold a846a17a
*)
EXTENDS Naturals, FiniteSets

CONSTANTS NAtStart, NAppears, NLeaves, Marker, FixAllHold, FixDrop, FixNoRehold

None == "none"
Descs == {"d1", "d2"}
Objs == {"O", "N1", "N2"}
Counts == Marker # "option"

VARIABLES at, made, n, seen, D, held, lost, ev
vars == <<at, made, n, seen, D, held, lost, ev>>

Init ==
  /\ at = "O"
  /\ made = 0
  /\ n = IF NAtStart THEN "present" ELSE "absent"
  /\ seen = NAtStart
  /\ D = [d \in Descs |-> [st |-> IF d = "d1" THEN "open" ELSE "closed", obj |-> "O"]]
  /\ held = [d \in Descs |-> IF d = "d1" /\ ~NAtStart THEN "O" ELSE None]
  /\ lost = [d \in Descs |-> d = "d1" /\ NAtStart]
  /\ ev = {}

HoldOk == FixAllHold => (n # "present" \/ Counts)

Open(d) ==
  /\ d = "d2" /\ D[d].st = "closed" /\ at # None
  /\ D' = [D EXCEPT ![d] = [st |-> "open", obj |-> at]]
  /\ held' = [held EXCEPT ![d] = IF HoldOk THEN at ELSE None]
  /\ lost' = [lost EXCEPT ![d] = ~HoldOk]
  /\ UNCHANGED <<at, made, n, seen, ev>>

Appear ==
  /\ NAppears /\ n = "absent"
  /\ n' = "present"
  /\ UNCHANGED <<at, made, seen, D, held, lost, ev>>

Hello ==
  /\ n = "present" /\ ~seen
  /\ seen' = TRUE
  /\ IF FixDrop /\ ~Counts
     THEN /\ held' = [d \in Descs |-> None]
          /\ lost' = [d \in Descs |-> lost[d] \/ D[d].st = "open"]
     ELSE UNCHANGED <<held, lost>>
  /\ UNCHANGED <<at, made, n, D, ev>>

Leave ==
  /\ NLeaves /\ n = "present" /\ seen
  /\ n' = "gone"
  /\ UNCHANGED <<at, made, seen, D, held, lost, ev>>

Rehold(d) ==
  /\ ~FixNoRehold /\ D[d].st = "open" /\ held[d] = None /\ lost[d] /\ HoldOk /\ at # None
  /\ held' = [held EXCEPT ![d] = at]
  /\ lost' = [lost EXCEPT ![d] = FALSE]
  /\ UNCHANGED <<at, made, n, seen, D, ev>>

Write(d) ==
  /\ D[d].st = "open"
  /\ LET o == IF held[d] # None THEN held[d] ELSE at IN
       /\ o # None
       /\ ev' = ev \cup {<<d, "w", o>>}
  /\ UNCHANGED <<at, made, n, seen, D, held, lost>>

Close(d) ==
  /\ D[d].st = "open"
  /\ D' = [D EXCEPT ![d].st = "done"]
  /\ held' = [held EXCEPT ![d] = None]
  /\ UNCHANGED <<at, made, n, seen, lost, ev>>

Replace ==
  /\ n = "present" /\ made < 2
  /\ IF \E d \in Descs : held[d] # None /\ held[d] = at
     THEN /\ ev' = ev \cup {<<"page", "refused", seen>>}
          /\ UNCHANGED <<at, made>>
     ELSE /\ made' = made + 1
          /\ at' = IF made = 0 THEN "N1" ELSE "N2"
          /\ UNCHANGED ev
  /\ UNCHANGED <<n, seen, D, held, lost>>

Done == \A d \in Descs : D[d].st # "open"

Next ==
  \/ Appear \/ Hello \/ Leave \/ Replace
  \/ \E d \in Descs : Open(d) \/ Rehold(d) \/ Write(d) \/ Close(d)
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

HeldOwn == \A d \in Descs : held[d] # None => held[d] = D[d].obj
OlderNotRefused == <<"page", "refused", TRUE>> \notin ev

NotReachHeldAfterLeave == ~(n = "gone" /\ held["d2"] # None /\ lost["d1"])
NotReachDropped == ~(seen /\ lost["d1"] /\ ~NAtStart)
NotReachRefusedEarly == <<"page", "refused", FALSE>> \notin ev
====
