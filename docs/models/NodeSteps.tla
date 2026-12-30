---- MODULE NodeSteps ----
(* One file a program holds open through a kernel descriptor (VfsNode in src/kernel/vfs-file.ts),
   while another tab changes the file and other programs of the same kernel open it (#2777). The
   node keeps what it read in one object (its ranged pages, or the whole file), and a reread drops
   that object so that the next step reads the file again. A step that waits, for the file's size
   or for a page, goes on with the object it chose, so a reread in between must not drop it.

   The file has two parts in one page: own, which only the program writes, and peer, which only
   the other tab writes. Each counts the writes to it.

   Peer         the other tab writes its part and posts a notice.
   Hear         the notice reaches this kernel: Launcher.rewritten, VfsNodes.rewritten, reread.
   Open         another program of this kernel opens the file: VfsNodes.open, reopened, reread.
   Reread       what both do. While a step runs (FixWrite for a write or read, FixSave for a save)
                or the node has unsaved bytes (FixDirty), the object stays, and with FixLater the
                node is marked outdated. Otherwise the object is dropped at once. A step that was
                using a dropped object keeps using it (detached).
   Begin        the next step in the node's queue starts (VfsNode.serial, step): a write, a read,
                a save in the background, a sync or the close, each a save.
   Look, Made   prepare: with no object, the step reads the file's size, waits, and makes one.
   Ask, Fill    AsyncRangedFile.fetch: the step asks for a page that isn't there and waits; what
                it gets is the page as it was when it asked. If the file was cut since Look, the
                object ends where the file ends (Pages.ended), as in ChangeRing. Here the other
                tab only writes, so the file never gets shorter. If the file isn't the one the
                object was made for, a step with nothing unsaved makes a new object and asks again,
                as after Reread (readRanged, and onRanged for a write, #3133, #3160: ReplacedRead).
   Renew        a write that grows the file saves what the node holds back before it asks whether
                the root has room for more (VfsNode.through, flush). Renewed: they are in the
                file and the write goes on with the object it chose. RenewFail: the node is dirty
                again and the write fails, so the program isn't told that it succeeded.
   Put          the write puts its bytes into the object it chose and marks the node dirty
                (AsyncRangedFile.write, markDirty). The program is told the write succeeded.
   Answer       the read returns what the object holds.
   Save         VfsNode.flush: with nothing unsaved, or no object, it is done and answers ok.
                Otherwise it clears dirty and starts to write the object's unsaved bytes.
   Land         they are in the file: only the written range, so the peer's part stays.
   Fail         the write to the file fails: the node is dirty again. A sync or close reports it;
                a save in the background leaves it for the next one.
   End          the step ends (step's finally): an outdated node with nothing unsaved drops its
                object.

   Kept: once a sync or close answered ok, every write that succeeded before it is in the file.
   Fresh: a read that starts with nothing unsaved sees each change this kernel had heard of.
   Remembered: between steps, a node is outdated only while it has unsaved bytes.

   Bounds: Writes writes, Changes changes by the other tab, Opens opens, Fails failed saves, one
   page. Left out: a file that is moved, removed or revoked meanwhile (BoundOpen, HeldHandles and
   ReleaseRequest), a write past the end that goes straight to the file (HeldEnd), and file
   systems without ranged writes, where a save writes the whole file, the peer's part too.

   Code (compared with this model; `npm run models -- --stamp NodeSteps` after comparing again):
     src/kernel/vfs-file.ts VfsNode.serial 6510b12c
     src/kernel/vfs-file.ts VfsNode.step 4eab6520
     src/kernel/vfs-file.ts VfsNode.reread 701c4f6a
     src/kernel/vfs-file.ts VfsNode.reopened f8ecc573
     src/kernel/vfs-file.ts VfsNode.prepare 053c16f9
     src/kernel/vfs-file.ts VfsNode.pread 6759275a
     src/kernel/vfs-file.ts VfsNode.pwrite 4c21d595
     src/kernel/vfs-file.ts VfsNode.through c17e7727
     src/kernel/vfs-file.ts VfsNode.markDirty 29c7ffd9
     src/kernel/vfs-file.ts VfsNode.flush 0d852cdc
     src/kernel/vfs-file.ts VfsNodes.rewritten 1f3a2dba
     src/fs/ranged.ts AsyncRangedFile.fetch 7b0359f6
     src/fs/ranged.ts AsyncRangedFile.read c86671e1
     src/fs/ranged.ts AsyncRangedFile.write 6acfea29
     src/fs/ranged.ts AsyncRangedFile.writeBack b98b793e
*)
EXTENDS Naturals

CONSTANTS Writes, Changes, Opens, Fails, FixWrite, FixSave, FixDirty, FixLater

NoObject == [made |-> FALSE, size |-> 0, page |-> FALSE, own |-> 0, peer |-> 0, unsaved |-> FALSE]
Saves == {"back", "sync", "close"}

VARIABLES own, peer, heard, opens, node, mine, detached, dirty, outdated, op, at, snap, since,
          written, promised, fails, stale, closed

vars == <<own, peer, heard, opens, node, mine, detached, dirty, outdated, op, at, snap, since,
          written, promised, fails, stale, closed>>

Object == IF detached THEN mine ELSE node

Keep(o) == IF detached THEN mine' = o /\ UNCHANGED node ELSE node' = o /\ UNCHANGED mine

Init ==
  /\ own = 0 /\ peer = 0 /\ heard = 0 /\ opens = 0
  /\ node = NoObject /\ mine = NoObject /\ detached = FALSE
  /\ dirty = FALSE /\ outdated = FALSE
  /\ op = "none" /\ at = "idle" /\ snap = [own |-> 0, peer |-> 0] /\ since = 0
  /\ written = 0 /\ promised = 0 /\ fails = 0 /\ stale = FALSE /\ closed = FALSE

Peer ==
  /\ peer < Changes
  /\ peer' = peer + 1
  /\ UNCHANGED <<own, heard, opens, node, mine, detached, dirty, outdated, op, at, snap, since,
                 written, promised, fails, stale, closed>>

Stepping == at # "idle" /\ (IF op \in Saves THEN FixSave ELSE FixWrite)

Reread ==
  IF Stepping \/ (FixDirty /\ dirty)
  THEN /\ outdated' = FixLater
       /\ UNCHANGED <<node, mine, detached>>
  ELSE /\ outdated' = FALSE
       /\ node' = NoObject
       /\ IF at \in {"ask", "fill", "put", "answer", "landing", "renewing"} /\ ~detached
          THEN mine' = node /\ detached' = TRUE
          ELSE UNCHANGED <<mine, detached>>

Hear ==
  /\ heard < peer
  /\ heard' = heard + 1
  /\ Reread
  /\ UNCHANGED <<own, peer, opens, dirty, op, at, snap, since, written, promised, fails, stale,
                 closed>>

Open ==
  /\ opens < Opens
  /\ opens' = opens + 1
  /\ Reread
  /\ UNCHANGED <<own, peer, heard, dirty, op, at, snap, since, written, promised, fails, stale,
                 closed>>

Begin(o) ==
  /\ at = "idle" /\ ~closed
  /\ o = "write" => written < Writes
  /\ o = "back" => dirty
  /\ op' = o
  /\ at' = IF o \in Saves THEN "save" ELSE IF node.made THEN "ask" ELSE "look"
  /\ since' = IF dirty THEN 0 ELSE heard
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, dirty, outdated, snap, written,
                 promised, fails, stale, closed>>

Look ==
  /\ at = "look"
  /\ snap' = [own |-> own, peer |-> peer]
  /\ at' = "made"
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, dirty, outdated, op, since,
                 written, promised, fails, stale, closed>>

Made ==
  /\ at = "made"
  /\ node' = [NoObject EXCEPT !.made = TRUE, !.size = snap.peer]
  /\ at' = "ask"
  /\ UNCHANGED <<own, peer, heard, opens, mine, detached, dirty, outdated, op, snap, since,
                 written, promised, fails, stale, closed>>

Then == IF op = "write" THEN "put" ELSE "answer"

Ask ==
  /\ at = "ask"
  /\ snap' = [own |-> own, peer |-> peer]
  /\ at' = IF Object.page THEN Then ELSE "fill"
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, dirty, outdated, op, since,
                 written, promised, fails, stale, closed>>

Fill ==
  /\ at = "fill"
  /\ Keep([Object EXCEPT !.page = TRUE, !.own = snap.own, !.peer = snap.peer])
  /\ at' = Then
  /\ UNCHANGED <<own, peer, heard, opens, detached, dirty, outdated, op, snap, since, written,
                 promised, fails, stale, closed>>

Renew ==
  /\ at = "ask" /\ op = "write" /\ dirty
  /\ dirty' = FALSE
  /\ at' = "renewing"
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, outdated, op, snap, since,
                 written, promised, fails, stale, closed>>

Renewed ==
  /\ at = "renewing"
  /\ own' = IF Object.unsaved THEN Object.own ELSE own
  /\ Keep([Object EXCEPT !.unsaved = FALSE])
  /\ at' = "ask"
  /\ UNCHANGED <<peer, heard, opens, detached, dirty, outdated, op, snap, since, written,
                 promised, fails, stale, closed>>

RenewFail ==
  /\ at = "renewing" /\ fails < Fails
  /\ fails' = fails + 1
  /\ dirty' = TRUE
  /\ at' = "end"
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, outdated, op, snap, since,
                 written, promised, stale, closed>>

Put ==
  /\ at = "put"
  /\ written' = written + 1
  /\ Keep([Object EXCEPT !.own = written + 1, !.unsaved = TRUE])
  /\ dirty' = TRUE
  /\ at' = "end"
  /\ UNCHANGED <<own, peer, heard, opens, detached, outdated, op, snap, since, promised, fails,
                 stale, closed>>

Answer ==
  /\ at = "answer"
  /\ stale' = (stale \/ Object.size < since \/ Object.peer < since)
  /\ at' = "end"
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, dirty, outdated, op, snap, since,
                 written, promised, fails, closed>>

Told(ok) ==
  /\ promised' = IF ok /\ op # "back" THEN written ELSE promised
  /\ closed' = (op = "close")

Save ==
  /\ at = "save"
  /\ IF ~dirty \/ ~node.made
     THEN Told(TRUE) /\ at' = "end" /\ UNCHANGED dirty
     ELSE dirty' = FALSE /\ at' = "landing" /\ UNCHANGED <<promised, closed>>
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, outdated, op, snap, since,
                 written, fails, stale>>

Land ==
  /\ at = "landing"
  /\ own' = IF Object.unsaved THEN Object.own ELSE own
  /\ Keep([Object EXCEPT !.unsaved = FALSE])
  /\ Told(TRUE)
  /\ at' = "end"
  /\ UNCHANGED <<peer, heard, opens, detached, dirty, outdated, op, snap, since, written, fails,
                 stale>>

Fail ==
  /\ at = "landing" /\ fails < Fails
  /\ fails' = fails + 1
  /\ dirty' = TRUE
  /\ Told(FALSE)
  /\ at' = "end"
  /\ UNCHANGED <<own, peer, heard, opens, node, mine, detached, outdated, op, snap, since,
                 written, stale>>

End ==
  /\ at = "end"
  /\ at' = "idle" /\ op' = "none"
  /\ detached' = FALSE /\ mine' = NoObject
  /\ snap' = [own |-> 0, peer |-> 0] /\ since' = 0
  /\ IF outdated /\ ~dirty
     THEN node' = NoObject /\ outdated' = FALSE
     ELSE UNCHANGED <<node, outdated>>
  /\ UNCHANGED <<own, peer, heard, opens, dirty, written, promised, fails, stale, closed>>

Over == closed /\ at = "idle" /\ UNCHANGED vars

Next ==
  \/ Peer \/ Hear \/ Open
  \/ \E o \in {"write", "read"} \cup Saves : Begin(o)
  \/ Look \/ Made \/ Renew \/ Renewed \/ RenewFail \/ Ask \/ Fill \/ Put \/ Answer \/ Save \/ Land \/ Fail \/ End \/ Over

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ own \in 0..Writes /\ peer \in 0..Changes /\ heard \in 0..peer /\ opens \in 0..Opens
  /\ written \in 0..Writes /\ promised \in 0..written /\ fails \in 0..Fails
  /\ {detached, dirty, outdated, stale, closed} \subseteq BOOLEAN
  /\ at \in {"idle", "look", "made", "ask", "renewing", "fill", "put", "answer", "save", "landing",
             "end"}
  /\ op \in {"none", "write", "read"} \cup Saves

Kept == own >= promised
Fresh == ~stale
Remembered == at = "idle" /\ outdated => dirty

NotReachKept == ~(closed /\ promised = Writes /\ own = Writes /\ heard = Changes /\ opens = Opens)
NotReachOutdatedWrite == ~(at = "put" /\ outdated)
NotReachOutdatedRenew == ~(at = "renewing" /\ outdated)
NotReachOutdatedSave == ~(at = "landing" /\ outdated)
====
