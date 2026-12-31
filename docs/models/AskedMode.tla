---- MODULE AskedMode ----
(* A file or folder that a WASI or WASIX program makes is never open to more people than the program
   asks for, although the call that makes it carries no mode, and one with the default mode doesn't stay
   closed.

   A thread of the program makes "made" at the name N. The C library sets the mode with its next call, if
   it isn't the default (Asks = "own": only the owner may read it; else "all"). A guest, another user,
   tries to open what is at N or M, in the same kernel or, with Peer, also in another one. stored is the
   mode of made in the metadata, which both kernels check: "none" until it is there, "own" or "all".
   With Peer it is stored closed at first (FixStore, OWN_BITS), else with the default, "all".
   note is the entry in the memory of the program's kernel (Unsettled): the name it has made at, if it
   waits for the next call. That kernel treats what is at that name as closed (FixNote).

   Create   the request to make the file arrives: the entry is there before the file is.
   Land     the file is at N. Store: its mode is stored. A guest that opens it in between finds it empty,
            and with another kernel may do so; what it opened then is judged by the check of each read.
   Made     the call is answered. If the program has ended meanwhile, the entry goes only now (FixGone,
            Unsettled.made): before, there was no file to open.
   Next     the thread's next call, but for umask, which mkdir reads in between. If it sets the mode, a message says so before that request (keeps,
            FixAsks, Unsettled.asks), so that nothing opens the file from then on. Then the request goes
            (Chmod), and only then the message that the mode was asked for (FixOrder, Turn.take). Else the message
            goes first, and says that it wasn't. It goes one way: the thread doesn't wait for it.
   Settle   the kernel takes the message. If the mode wasn't asked for and the file was stored closed, it
            opens it: it stores the default, but only if what is at the name is the file that was made, by
            its number (FixNumber, reachSame). Then the entry goes.
   Write    the program writes. Now the file has a content.
   Move     somebody renames the file from N to M: in this kernel, and the entry moves along (FixMove), or
            in the other one, which doesn't tell. Other: then another file, "other", whose owner has closed
            it, is put at N.
   End      the program ends, at any time: it asks for nothing more. A request that has arrived is still
            done, or its chmod is lost, and so are messages that the kernel hasn't taken yet. Its entries go, as if the mode wasn't asked for (FixEnd, ended()), but for one
            whose file isn't there yet.
   Crash    the tab ends: the memory goes, what is stored stays. Boot: another start does nothing here.
   Open     the guest opens what is at a name: what it has open then it keeps (has). Read: it reads that,
            if the check still allows it, or has no other mode to go by (Late: a file opened before its
            mode was stored).

   Secret   if the program asks for "own", the guest never reads what it writes, and never has the file
            open once its mode is stored.
   Kept     once the program has set the mode, the file has it.
   Theirs   nobody opens the other file.
   Default  if it asks for "all", the file is open once the thread has gone on, or the program has ended,
            and nothing is under way. Not after a crash with Peer: then the file stays closed, and is
            empty, since the program never got to its next call. Nor if another kernel has renamed it in
            that moment (peerMoved): its number isn't at the name any more.
   Empty    after a crash before the next call the file is empty, whatever its mode is.
   Waits    nothing is closed by an entry when no thread waits for its next call.

   Left out: a mode that the store refuses (NewRecord); that an open waits a while for the entry to go
   before it is refused (Dac.settled); mounts,
   where the host has the mode, and the computer sees the default for a moment; folders, for which "read"
   is to enter it. Rights by group.

   Code (compared with this model; `npm run models -- --stamp AskedMode` after comparing again):
     src/fs/unsettled.ts Unsettled.add 5eb2dc41
     src/fs/unsettled.ts Unsettled.moved 1b5fcf88
     src/fs/unsettled.ts Unsettled.made 02327fc4
     src/fs/unsettled.ts Unsettled.asks 3fe20ac3
     src/fs/unsettled.ts Unsettled.settle 9698549a
     src/fs/unsettled.ts Unsettled.ended e52ace45
     src/mount/mount-fs.ts MountFs.asked 370156b5
     src/mount/mount-fs.ts MountFs.ancestry 2460d857
     src/mount/mount-fs.ts MountFs.shown 3f933d9f
     src/fs/opfs.ts numbering 1e6ea8d0
     src/realm/sync-fs-dispatch.ts askedLater 98caedff
     src/kernel/host.ts settling 162f079f
     src/kernel/host.ts ended c6f50401
     src/process/wasi/wasi-host.ts Turn.take 90e68daf
     src/process/wasi/wasi-host.ts Turn.asks 83a8e766
     src/process/wasi/wasi-host.ts WasiHost.unasked ec9567f5
     src/process/wasi/wasi-runtime.ts settlingOf 25aed2df
*)
CONSTANTS Asks, Peer, FixNote, FixStore, FixNumber, FixMove, FixEnd, FixGone, FixOrder, FixAsks

N == "N"
M == "M"
Names == {N, M}
Off == FALSE

VARIABLES pc, req, at, stored, note, msg, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set
vars == <<pc, req, at, stored, note, msg, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>

\* pc: the thread. req: the request that the kernel has. msg: the message that is on its way.
Init ==
  /\ pc = "start" /\ req = "none" /\ at = [n \in Names |-> "none"] /\ stored = "none" /\ note = "none"
  /\ msg = "none" /\ text = FALSE /\ alive = TRUE /\ up = TRUE /\ has = FALSE /\ bare = FALSE /\ got = FALSE
  /\ otherMode = "own" /\ moved = FALSE /\ peerMoved = FALSE /\ next = FALSE
  /\ keeps = FALSE /\ set = FALSE

Create ==
  /\ up /\ alive /\ pc = "start" /\ pc' = "making" /\ req' = "land" /\ note' = N
  /\ UNCHANGED <<at, stored, msg, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>
Land ==
  /\ up /\ req = "land" /\ req' = "store" /\ at' = [at EXCEPT ![N] = "made"]
  /\ UNCHANGED <<pc, stored, note, msg, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>
First == IF Peer /\ FixStore THEN "own" ELSE "all"
Store ==
  /\ up /\ req = "store" /\ req' = "made" /\ stored' = First
  /\ UNCHANGED <<pc, at, note, msg, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>

\* What settling stores: the default at the name in the entry, for the file that was made.
Opens(name) ==
  IF First # "own" \/ name = "none" \/ keeps THEN UNCHANGED <<stored, otherMode>>
  ELSE IF at[name] = "made" THEN stored' = "all" /\ UNCHANGED otherMode
  ELSE IF at[name] = "other" /\ ~FixNumber THEN otherMode' = "all" /\ UNCHANGED stored
  ELSE UNCHANGED <<stored, otherMode>>
Made ==
  /\ up /\ req = "made" /\ req' = "none"
  /\ IF alive THEN pc' = "made" /\ UNCHANGED <<note, stored, otherMode>>
     ELSE /\ UNCHANGED pc
          /\ IF FixGone /\ note # "none" THEN note' = "none" /\ Opens(note) ELSE UNCHANGED <<note, stored, otherMode>>
  /\ UNCHANGED <<at, msg, text, alive, up, has, bare, got, moved, peerMoved, next, keeps, set>>

Next1 ==
  /\ up /\ alive /\ pc = "made" /\ next' = TRUE
  /\ keeps' = (Asks = "own" /\ FixAsks) /\ UNCHANGED set
  /\ IF Asks = "own" /\ FixOrder THEN pc' = "asks" /\ req' = "chmod" /\ UNCHANGED msg
     ELSE IF Asks = "own" THEN pc' = "asks" /\ req' = "chmod" /\ msg' = "default"
     ELSE pc' = "goes" /\ msg' = "default" /\ UNCHANGED req
  /\ UNCHANGED <<at, stored, note, text, alive, up, has, bare, got, otherMode, moved, peerMoved>>
\* The program names its own open file, so its chmod finds it wherever it is.
Chmod ==
  /\ up /\ req = "chmod" /\ req' = "none" /\ stored' = "own" /\ set' = TRUE /\ UNCHANGED keeps
  /\ IF alive THEN pc' = "goes" /\ msg' = (IF FixOrder THEN "asked" ELSE msg) ELSE UNCHANGED <<pc, msg>>
  /\ UNCHANGED <<at, note, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next>>
Settle ==
  /\ up /\ msg # "none" /\ msg' = "none" /\ note' = "none"
  /\ IF msg = "default" /\ note # "none" THEN Opens(note) ELSE UNCHANGED <<stored, otherMode>>
  /\ UNCHANGED <<pc, req, at, text, alive, up, has, bare, got, moved, peerMoved, next, keeps, set>>
Write ==
  /\ up /\ alive /\ pc = "goes" /\ pc' = "done" /\ text' = TRUE
  /\ UNCHANGED <<req, at, stored, note, msg, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>

Move ==
  /\ up /\ at[N] = "made" /\ ~moved /\ moved' = TRUE /\ at' = [at EXCEPT ![N] = "none", ![M] = "made"]
  /\ \/ note' = (IF FixMove /\ note = N THEN M ELSE note) /\ UNCHANGED peerMoved
     \/ Peer /\ stored # "none" /\ peerMoved' = TRUE /\ UNCHANGED note
  /\ UNCHANGED <<pc, req, stored, msg, text, alive, up, has, bare, got, otherMode, next, keeps, set>>
Other ==
  /\ up /\ moved /\ at[N] = "none" /\ at' = [at EXCEPT ![N] = "other"]
  /\ UNCHANGED <<pc, req, stored, note, msg, text, alive, up, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>

End ==
  /\ up /\ alive /\ pc # "start" /\ alive' = FALSE /\ msg' = "none"
  /\ req' \in {req, IF req = "chmod" THEN "none" ELSE req} /\ UNCHANGED <<keeps, set>>
  /\ IF FixEnd /\ req \notin {"land", "store", "made"} /\ note # "none"
     THEN note' = "none" /\ Opens(note)
     ELSE UNCHANGED <<note, stored, otherMode>>
  /\ UNCHANGED <<pc, at, text, up, has, bare, got, moved, peerMoved, next>>
Crash ==
  /\ up /\ pc # "start" /\ up' = FALSE /\ alive' = FALSE /\ note' = "none" /\ msg' = "none" /\ req' = "none"
  /\ UNCHANGED <<pc, at, stored, text, has, bare, got, otherMode, moved, peerMoved, next, keeps, set>>

Closed(n, here) == here /\ FixNote /\ note = n
May(here) == {n \in Names : at[n] = "made" /\ ~Closed(n, here) /\ stored \in {"none", "all"}}
Kernels == IF Peer \/ ~up THEN BOOLEAN ELSE {TRUE}
Open ==
  /\ ~has /\ \E here \in Kernels : May(here) # {}
  /\ has' = TRUE /\ bare' = (stored = "none")
  /\ UNCHANGED <<pc, req, at, stored, note, msg, text, alive, up, got, otherMode, moved, peerMoved, next, keeps, set>>
\* Each read of a file that was opened before its mode was stored is checked again.
Read ==
  /\ has /\ text /\ ~got /\ (~bare \/ stored = "all") /\ got' = TRUE
  /\ UNCHANGED <<pc, req, at, stored, note, msg, text, alive, up, has, bare, otherMode, moved, peerMoved, next, keeps, set>>

Next == \/ Create \/ Land \/ Store \/ Made \/ Next1 \/ Chmod \/ Settle \/ Write \/ Move \/ Other \/ End
        \/ Crash \/ Open \/ Read
Spec == Init /\ [][Next]_vars

Quiet == req = "none" /\ msg = "none" /\ stored # "none" /\ (pc = "done" \/ ~alive)
Secret == Asks = "own" => ~got /\ (has => bare \/ (~alive /\ ~text))
Kept == set => stored = "own"
Theirs == otherMode = "own"
Default == (Asks = "all" /\ Quiet /\ up /\ ~peerMoved) => stored = "all" /\ note = "none"
Empty == (~up /\ ~next) => ~text
Waits == Quiet => note = "none"
NotOpened == ~(has /\ ~bare)
NotShut == ~(~up /\ stored = "own" /\ Asks = "all")
NotOther == ~(at[N] = "other" /\ note = M)
NotGone == ~(~alive /\ up /\ req = "made")
====
