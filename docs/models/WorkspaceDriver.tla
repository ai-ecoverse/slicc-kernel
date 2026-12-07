---- MODULE WorkspaceDriver ----
(* The Cloudflare Workspace mount driver and its write-behind: Draft and DriverState in
   src/cloudflare/computer-driver.ts (handles, drafts, write-behind timers, retirement on
   reclaim, exclusive creates), within and timedFilesystem in src/cloudflare/workspace-timeout.ts,
   and landed and Run.exit in src/cloudflare/computer.ts.

   Where this meets SqliteRoot (docs/models/SqliteRoot.tla): the Workspace shares the Durable
   Object's SQLite database. SqliteRoot models the kernel's own SQLite root; this model covers
   the /workspace mount's driver over @cloudflare/computer's Workspace.

   The driver is a single-threaded actor whose operations are serialized by DriverState.serial
   (one driver op executes at a time, interleaving with the Workspace backend, timers, and
   external writers at every await). A Workspace backend call has an issue and a later apply/reply
   (which may time out after backendTimeoutMs = 15 s, leaving the backend effect in flight so it
   may apply late or never). A Draft starts workspace.fs.writeFile(path, stream) on creation; the
   Workspace links the file atomically only when controller.close() completes (never on an open or
   aborted stream).

   Actions (each mapped to the code):
     OpenStart        DriverState.open: starts an open (plain create, exclusive create, read, or
                      write). If a created draft exists, skips lstat; else awaits fs.lstat.
     OpenLstat        Reply of fs.lstat in DriverState.open: checks EEXIST/ENOENT, then either
                      opens the existing file or enters createFile.
     OpenExclReply    Reply (ok, EEXIST, or ETIMEDOUT) of fs.writeFile(..., { exclusive: true })
                      in DriverState.createFile. On ok or ETIMEDOUT, enters retire(at).
     OpenRetireReply  Reply (ok or ETIMEDOUT) of stale.abandon() in DriverState.retire called
                      from createFile. With FixConfirmedClaim (f5f503b1), an ETIMEDOUT during
                      retire after a confirmed exclusive writeFile still succeeds the open.
     WriteStart       DriverState.write: rejects retired handles with ESTALE (FixRetireHandles,
                      1d0edc8f) and read-only handles with EBADF. If no draft exists, awaits
                      fs.stat in draftFor; otherwise emits into the draft.
     WriteStatReply   Reply of fs.stat in DriverState.draftFor: creates a Draft and emits bytes.
     ReadStart        DriverState.read: rejects retired handles with ESTALE. If a draft exists,
                      removes it from drafts/closed and awaits draft.finish(); else returns.
     Release          DriverState.release: deletes handle. If drafting and no other handle is
                      writing(path), either schedules write-behind (later: adds to closed and
                      arms timer) or (when writeBehind = FALSE) awaits finish(path).
     UnlinkStart      DriverState.unlink: if a draft exists and !writing(path), deletes it and
                      awaits draft.abandon() (returning early if draft.created); else awaits
                      finish(path) then fs.rm(at).
     UnlinkRmReply    Reply (ok or ETIMEDOUT) of fs.rm(at) in DriverState.unlink.
     TruncateStart    DriverState.setattr({ size: 0 }) -> DriverState.truncateTo(at, 0): if a
                      draft with written bytes exists and !writing(path), deletes it from drafts
                      and closed, awaits draft.abandon(), and installs a fresh truncated draft.
                      With FixTruncateSchedule, schedules later(at, behind) (or finish(at) when
                      !WriteBehind); without it (main), leaves the fresh draft unscheduled.
     TruncateReply    Reply of draft.abandon() in DriverState.truncateTo(at, 0).
     FinishReply      Reply (ok or ETIMEDOUT) of Draft.finish() (controller.close() + within
                      committed) for Read, Release, Flush, or Unlink. On ETIMEDOUT, the closed
                      stream stays in flight (lateCommits) and may apply later.
     AbandonReply     Reply (ok or ETIMEDOUT) of Draft.abandon() (controller.error + within
                      committed) for Unlink. An errored stream never links in the Workspace.
     TimerFire        Write-behind timer (idleMs / maxMs) fires and enters DriverState.flush(FALSE)
                      through serial (when idle). Clears timers and closed; skips if writing(path).
     RunEnd           Run process ends (run.process.ended resolves): enters landed(driver) which
                      runs up to LANDING_ROUNDS of driver.flush(FixLandOpen) + settled().
     LandStep         One round of landed(driver) in src/cloudflare/computer.ts: runs flush(open)
                      (with FixLandOpen, ba985481, open = TRUE; without it, open = FALSE) and
                      exits once !driver.pending() or after LANDING_ROUNDS.
     OtherRemove      Another writer (workspace.fs or another mount) removes the path.
     OtherCreate      Another writer creates or overwrites the path with a new inode.
     LateApply        A timed-out exclusive writeFile, timed-out rm, or timed-out closed draft
                      commit applies in the Workspace backend (documented passthrough/timeout
                      behavior).

   Timing: the write-behind timer (idleMs = 50 ms, maxMs = 1000 ms) is assumed to fire within
   maxMs while armed; the model checks that whenever an unowned draft awaits write-behind, closed
   is set and the timer is armed (WriteBehindScheduled). It does not measure elapsed time.

   Promises, pinned to the code:
     ClaimFirst           An exclusive open succeeds only once the driver's exclusive writeFile
                          created the empty file (068f6870, FixClaimAwait).
     NoStaleDraft         ApplyDraftCommit does not publish an older draft over a driver reclaim
                          (5808aeb6, FixRetireDraft).
     StaleRefuse          ApplyDraftCommit does not publish writes from a stale handle over the
                          reclaimed file (1d0edc8f, FixRetireHandles). Both invariants exclude
                          LateCommitApply: FinishTimeout drops the draft identity, and the
                          timed-out backend write may still replace newer bytes.
     ConfirmedClaim       An exclusive open whose writeFile succeeded never fails with ETIMEDOUT
                          when retiring a stale draft times out (f5f503b1, FixConfirmedClaim).
     NoPartialCommit      Only completed streams link, an assumption about the Workspace backend.
     WriteBehindScheduled Whenever a draft exists with writeBehind enabled, no writer handle is
                          open on it, and no driver op is currently finishing/abandoning it, the
                          path is in closed and a write-behind timer is armed.
     ExitLanded           Once a run's exit event fires (with no backend timeouts during landing),
                          no draft remains uncommitted in driver.drafts (ba985481, FixLandOpen).
     IdleNoTimer          Once exited with no draft or queued path, no timer is armed.

   Bounds and what is left out: one path, two handles, up to MaxOps driver operations, OtherOps
   external writer actions, and Timeouts backend timeouts. Directory operations, symlinks, hard
   links, rename, chmod, read-only mounts, readdir, and kernel-side detached-fd page caches
   (src/fs/ranged.ts, src/kernel/vfs-file.ts) are left out. A pass assumes every caller runs the
   current kernel protocol. The must-hold configs exclude direct read-only opens and truncates.
   BrokenReadDrafting holds a read-only driver handle on a created draft without reading it,
   so writer close does not schedule the path. BrokenTruncateSchedule replaces a closed draft
   with written bytes without requeuing the new empty draft. These are direct-driver traces.
   Neither guest case reproduced on the unfixed sliccBackend route (#2607, hosted attempt 2):
   independent backing reads before exit saw the truncate and the closed writer's last bytes
   while its guest reader remained open. The proposed truncate fix (#2606) gave the same guest
   result. Neither switch is a shipped fix. See README, WorkspaceDriver, for the hosted controls.

   Code (compared with this model; `npm run models -- --stamp WorkspaceDriver` after comparing again):
     src/cloudflare/computer-driver.ts Draft.constructor 3131cf3c
     src/cloudflare/computer-driver.ts Draft.emit 4ef04071
     src/cloudflare/computer-driver.ts Draft.fill 937cca70
     src/cloudflare/computer-driver.ts Draft.write b3697761
     src/cloudflare/computer-driver.ts Draft.abandon 04830e37
     src/cloudflare/computer-driver.ts Draft.finish e37598de
     src/cloudflare/computer-driver.ts DriverState.writing 0827aa95
     src/cloudflare/computer-driver.ts DriverState.stopTimers 084d971e
     src/cloudflare/computer-driver.ts DriverState.flush b8e2be42
     src/cloudflare/computer-driver.ts DriverState.later 9d00f3fa
     src/cloudflare/computer-driver.ts DriverState.finish e67b7f60
     src/cloudflare/computer-driver.ts DriverState.draftFor 01309883
     src/cloudflare/computer-driver.ts DriverState.handle 87216d41
     src/cloudflare/computer-driver.ts DriverState.truncateTo 3addbdce
     src/cloudflare/computer-driver.ts DriverState.createFile b396dc86
     src/cloudflare/computer-driver.ts DriverState.retire b7909335
     src/cloudflare/computer-driver.ts DriverState.open 05ff85d7
     src/cloudflare/computer-driver.ts DriverState.read ae128ae3
     src/cloudflare/computer-driver.ts DriverState.write 52c28fff
     src/cloudflare/computer-driver.ts DriverState.release a46aab7b
     src/cloudflare/computer-driver.ts DriverState.unlink aeb64c40
     src/cloudflare/computer-driver.ts DriverState.setattr c3726a03
     src/cloudflare/workspace-timeout.ts within 9cb6b4f8
     src/cloudflare/workspace-timeout.ts timedFilesystem ce009c4d
     src/cloudflare/computer.ts landed 86a5c5fd
     src/cloudflare/computer.ts Run.exit e3bb4c0d
*)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Handles,        \* set of handle slots, e.g. {1, 2}
  MaxOps,         \* bound on driver client operations
  OtherOps,       \* bound on external writer operations
  Timeouts,       \* bound on backend timeouts
  WriteBehind,    \* TRUE or FALSE
  AllowReadOpen,  \* TRUE to allow read-only opens (tests open on pending created draft)
  AllowTruncate,  \* TRUE to allow setattr({ size: 0 }) on closed drafts
  FixClaimAwait,      \* 068f6870: await exclusive writeFile before open succeeds
  FixRetireDraft,     \* 5808aeb6: retire stale drafts after exclusive create commits
  FixRetireHandles,   \* 1d0edc8f: retire old handles when a name is reclaimed
  FixConfirmedClaim,  \* f5f503b1: ignore ETIMEDOUT from retire after confirmed exclusive claim
  FixLandOpen,        \* ba985481: landed() calls flush(TRUE) to commit open drafts before exit
  FixReadDrafting,    \* proposed: open() on pending created draft sets drafting = flags.write
  FixTruncateSchedule \* proposed: truncateTo(path, 0) schedules later/finish for fresh draft

MaxGen == MaxOps + 2
LandingRounds == 2

VARIABLES
  \* Backend (Workspace) state for the single path
  beExists,       \* BOOLEAN: whether the file exists in Workspace
  beIno,          \* 0..MaxGen: current inode (0 when !beExists)
  beNextIno,      \* 1..(MaxGen + 1): next inode to allocate
  beOwner,        \* "none" | "other" | "excl" | "plain" | "driver"
  beGen,          \* 0..MaxGen: driver generation of current file (0 if other/none)
  bePartial,      \* BOOLEAN: TRUE if an unclosed/aborted stream ever linked (must stay FALSE)

  \* Driver state (DriverState)
  handles,        \* [Handles -> [state, write, drafting, openGen]]
  draft,          \* [active, created, exclusive, gen, fromStale, hasBytes]
  closed,         \* BOOLEAN: path is in DriverState.closed
  timer,          \* BOOLEAN: write-behind timer is armed
  driverGen,      \* 0..MaxGen: increments on each driver reclaim (createFile)

  \* Currently serialized driver operation (DriverState.serial)
  op,             \* "idle" | "open_lstat" | "open_excl_write" | "open_retire"
                  \* | "write_stat" | "finish" | "abandon" | "unlink_rm"
  opH,            \* 0 \cup Handles: handle involved in op
  opMode,         \* "none" | "excl" | "plain" | "write" | "read"
                  \* | "retire_excl_ok" | "retire_excl_to" | "retire_plain"
                  \* | "fin_read" | "fin_rel" | "fin_flush" | "fin_land" | "fin_unlink"
                  \* | "ab_unlink_created" | "ab_unlink_exist"
  opDraft,        \* snapshot of draft being finished/abandoned

  \* Run / landing state (sliccBackend)
  runState,       \* "running" | "ending" | "exited"
  landRound,      \* 0..LandingRounds
  landTimedOut,   \* BOOLEAN: TRUE if a timeout occurred during landing

  \* In-flight late backend effects (from timed-out calls)
  lateExcl,       \* BOOLEAN: timed-out exclusive writeFile still in flight
  lateRm,         \* BOOLEAN: timed-out rm still in flight
  lateCommit,     \* BOOLEAN: timed-out closed draft commit still in flight

  \* Ghost violation trackers
  badClaimOpen,       \* exclusive open returned without backend claim succeeding
  badStaleDraft,      \* stale draft committed over a replacement file
  badStaleHandle,     \* retired handle wrote over a replacement file
  badConfirmedClaim,  \* confirmed exclusive claim failed with ETIMEDOUT during retire

  \* Bounds counters
  ops,
  otherOps,
  timeouts

beVars == <<beExists, beIno, beNextIno, beOwner, beGen, bePartial>>
drvVars == <<handles, draft, closed, timer, driverGen>>
opVars == <<op, opH, opMode, opDraft>>
runVars == <<runState, landRound, landTimedOut>>
lateVars == <<lateExcl, lateRm, lateCommit>>
ghostVars == <<badClaimOpen, badStaleDraft, badStaleHandle, badConfirmedClaim>>
cntVars == <<ops, otherOps, timeouts>>
vars == <<beVars, drvVars, opVars, runVars, lateVars, ghostVars, cntVars>>

NoHandle == [state |-> "free", write |-> FALSE, drafting |-> FALSE, openGen |-> 0]
NoDraft == [active |-> FALSE, created |-> FALSE, exclusive |-> FALSE,
            gen |-> 0, fromStale |-> FALSE, hasBytes |-> FALSE]

FreeHandles == {h \in Handles : handles[h].state = "free"}
Writing == \E h \in Handles : handles[h].state = "open" /\ handles[h].drafting
WriterOpen == \E h \in Handles : handles[h].state = "open" /\ handles[h].write

\* Retire handles and/or stale draft for path (DriverState.retire)
RetiredHandles ==
  IF FixRetireHandles
  THEN [h \in Handles |->
         IF handles[h].state = "open"
         THEN [handles[h] EXCEPT !.state = "retired", !.drafting = FALSE]
         ELSE handles[h]]
  ELSE handles

\* Apply a draft commit to the backend
ApplyDraftCommit(d) ==
  /\ beExists' = TRUE
  /\ beIno' = IF beExists THEN beIno ELSE beNextIno
  /\ beNextIno' = IF beExists THEN beNextIno ELSE beNextIno + 1
  /\ beOwner' = IF d.created THEN "plain" ELSE "driver"
  /\ beGen' = d.gen
  /\ bePartial' = bePartial
  /\ badStaleDraft' =
       (badStaleDraft \/ (beExists /\ beGen > d.gen /\ beOwner \in {"excl", "plain"}))
  /\ badStaleHandle' =
       (badStaleHandle \/ (d.fromStale /\ beExists /\ beOwner \in {"excl", "plain"}))

Init ==
  /\ beExists = TRUE
  /\ beIno = 1
  /\ beNextIno = 2
  /\ beOwner = "other"
  /\ beGen = 0
  /\ bePartial = FALSE
  /\ handles = [h \in Handles |-> NoHandle]
  /\ draft = NoDraft
  /\ closed = FALSE
  /\ timer = FALSE
  /\ driverGen = 0
  /\ op = "idle"
  /\ opH = 0
  /\ opMode = "none"
  /\ opDraft = NoDraft
  /\ runState = "running"
  /\ landRound = 0
  /\ landTimedOut = FALSE
  /\ lateExcl = FALSE
  /\ lateRm = FALSE
  /\ lateCommit = FALSE
  /\ badClaimOpen = FALSE
  /\ badStaleDraft = FALSE
  /\ badStaleHandle = FALSE
  /\ badConfirmedClaim = FALSE
  /\ ops = 0
  /\ otherOps = 0
  /\ timeouts = 0

\* --- DriverState.open ---

OpenStart(h, mode) ==
  /\ op = "idle"
  /\ runState = "running"
  /\ ops < MaxOps
  /\ h \in FreeHandles
  /\ mode \in (IF AllowReadOpen THEN {"excl", "plain", "write", "read"} ELSE {"excl", "plain", "write"})
  /\ ops' = ops + 1
  /\ IF draft.active /\ draft.created
     THEN \* Skips lstat: pending = TRUE
       IF mode = "excl"
       THEN \* EEXIST
         /\ UNCHANGED <<beVars, drvVars, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>
       ELSE \* Opens pending created draft
         /\ handles' = [handles EXCEPT ![h] =
              [state |-> "open",
               write |-> (mode # "read"),
               drafting |-> (IF FixReadDrafting THEN (mode # "read") ELSE TRUE),
               openGen |-> driverGen]]
         /\ UNCHANGED <<beVars, draft, closed, timer, driverGen, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE \* Awaits fs.lstat(at)
       /\ op' = "open_lstat"
       /\ opH' = h
       /\ opMode' = mode
       /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, otherOps, timeouts>>

OpenLstat ==
  /\ op = "open_lstat"
  /\ IF beExists
     THEN \* File exists in Workspace
       IF opMode = "excl"
       THEN \* EEXIST
         /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
         /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>
       ELSE \* Open existing file
         /\ handles' = [handles EXCEPT ![opH] =
              [state |-> "open", write |-> (opMode # "read"), drafting |-> FALSE, openGen |-> driverGen]]
         /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
         /\ UNCHANGED <<beVars, draft, closed, timer, driverGen, runVars, lateVars, ghostVars, cntVars>>
     ELSE \* ENOENT from lstat
       IF opMode \in {"write", "read"}
       THEN \* ENOENT (flags.create = FALSE)
         /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
         /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>
       ELSE IF opMode = "excl"
       THEN
         IF FixClaimAwait
         THEN \* Await fs.writeFile(at, empty, { exclusive: true })
           /\ op' = "open_excl_write"
           /\ UNCHANGED <<beVars, drvVars, opH, opMode, opDraft, runVars, lateVars, ghostVars, cntVars>>
         ELSE \* Pre-068f6870: create exclusive draft without awaiting backend writeFile
           /\ driverGen' = driverGen + 1
           /\ draft' = [active |-> TRUE, created |-> TRUE, exclusive |-> TRUE,
                        gen |-> driverGen + 1, fromStale |-> FALSE, hasBytes |-> FALSE]
           /\ handles' = [handles EXCEPT ![opH] =
                [state |-> "open", write |-> TRUE, drafting |-> TRUE, openGen |-> driverGen + 1]]
           /\ badClaimOpen' = TRUE
           /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
           /\ UNCHANGED <<beVars, closed, timer, runVars, lateVars,
                          badStaleDraft, badStaleHandle, badConfirmedClaim, cntVars>>
       ELSE \* opMode = "plain" (plain O_CREAT): calls createFile -> retire(at) -> new Draft(created=TRUE)
         /\ IF draft.active
            THEN \* Retire handles + delete stale draft + await stale.abandon()
              /\ handles' = RetiredHandles
              /\ opDraft' = draft
              /\ draft' = NoDraft
              /\ closed' = FALSE
              /\ op' = "open_retire"
              /\ opMode' = "retire_plain"
              /\ UNCHANGED <<beVars, timer, driverGen, opH, runVars, lateVars, ghostVars, cntVars>>
            ELSE \* No stale draft to abandon; retire handles + create new draft immediately
              /\ driverGen' = driverGen + 1
              /\ handles' = [RetiredHandles EXCEPT ![opH] =
                   [state |-> "open", write |-> TRUE, drafting |-> TRUE, openGen |-> driverGen + 1]]
              /\ draft' = [active |-> TRUE, created |-> TRUE, exclusive |-> FALSE,
                           gen |-> driverGen + 1, fromStale |-> FALSE, hasBytes |-> FALSE]
              /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
              /\ UNCHANGED <<beVars, closed, timer, runVars, lateVars, ghostVars, cntVars>>

\* Reply of fs.writeFile(at, empty, { exclusive: true })
OpenExclOk ==
  /\ op = "open_excl_write"
  /\ ~beExists \* Backend creates empty file exclusively
  /\ beExists' = TRUE
  /\ beIno' = beNextIno
  /\ beNextIno' = beNextIno + 1
  /\ beOwner' = "excl"
  /\ beGen' = driverGen + 1
  /\ bePartial' = bePartial
  /\ driverGen' = driverGen + 1
  /\ IF FixRetireDraft /\ draft.active
     THEN \* Retire handles + abandon stale draft
       /\ handles' = RetiredHandles
       /\ opDraft' = draft
       /\ draft' = NoDraft
       /\ closed' = FALSE
       /\ op' = "open_retire"
       /\ opMode' = "retire_excl_ok"
       /\ UNCHANGED <<timer, opH, runVars, lateVars, ghostVars, cntVars>>
     ELSE \* Either no stale draft, or pre-5808aeb6 (stale draft NOT retired!)
       /\ handles' = [RetiredHandles EXCEPT ![opH] =
            [state |-> "open", write |-> TRUE, drafting |-> FALSE, openGen |-> driverGen + 1]]
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<draft, closed, timer, runVars, lateVars, ghostVars, cntVars>>

OpenExclExists ==
  /\ op = "open_excl_write"
  /\ beExists \* Another writer took the name -> EEXIST
  /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
  /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>

OpenExclTimeout ==
  /\ op = "open_excl_write"
  /\ timeouts < Timeouts
  /\ timeouts' = timeouts + 1
  /\ lateExcl' = TRUE \* Backend may still apply the exclusive create later
  /\ driverGen' = driverGen + 1
  /\ IF FixRetireDraft /\ draft.active
     THEN \* ETIMEDOUT -> retire(at) before rethrowing
       /\ handles' = RetiredHandles
       /\ opDraft' = draft
       /\ draft' = NoDraft
       /\ closed' = FALSE
       /\ op' = "open_retire"
       /\ opMode' = "retire_excl_to"
       /\ UNCHANGED <<beVars, timer, opH, runVars, lateRm, lateCommit, ghostVars, ops, otherOps>>
     ELSE
       /\ handles' = RetiredHandles
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, draft, closed, timer, runVars, lateRm, lateCommit, ghostVars, ops, otherOps>>

\* Reply of stale.abandon() inside DriverState.retire(at)
OpenRetireOk ==
  /\ op = "open_retire"
  /\ IF opMode = "retire_excl_ok"
     THEN
       /\ handles' = [handles EXCEPT ![opH] =
            [state |-> "open", write |-> TRUE, drafting |-> FALSE, openGen |-> driverGen]]
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, draft, closed, timer, driverGen, runVars, lateVars, ghostVars, cntVars>>
     ELSE IF opMode = "retire_excl_to"
     THEN \* Rethrows the exclusive writeFile's ETIMEDOUT
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>
     ELSE \* opMode = "retire_plain": creates new plain draft
       /\ driverGen' = driverGen + 1
       /\ handles' = [handles EXCEPT ![opH] =
            [state |-> "open", write |-> TRUE, drafting |-> TRUE, openGen |-> driverGen + 1]]
       /\ draft' = [active |-> TRUE, created |-> TRUE, exclusive |-> FALSE,
                    gen |-> driverGen + 1, fromStale |-> FALSE, hasBytes |-> FALSE]
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, closed, timer, runVars, lateVars, ghostVars, cntVars>>

OpenRetireTimeout ==
  /\ op = "open_retire"
  /\ timeouts < Timeouts
  /\ timeouts' = timeouts + 1
  /\ IF opMode = "retire_excl_ok"
     THEN
       IF FixConfirmedClaim
       THEN \* f5f503b1: ignore ETIMEDOUT from retire after confirmed exclusive claim
         /\ handles' = [handles EXCEPT ![opH] =
              [state |-> "open", write |-> TRUE, drafting |-> FALSE, openGen |-> driverGen]]
         /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
         /\ UNCHANGED <<beVars, draft, closed, timer, driverGen, runVars, lateVars, ghostVars, ops, otherOps>>
       ELSE \* Pre-f5f503b1: confirmed exclusive claim fails with ETIMEDOUT!
         /\ badConfirmedClaim' = TRUE
         /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
         /\ UNCHANGED <<beVars, drvVars, runVars, lateVars,
                        badClaimOpen, badStaleDraft, badStaleHandle, ops, otherOps>>
     ELSE \* retire_excl_to or retire_plain: open fails with ETIMEDOUT
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, ops, otherOps>>

\* --- DriverState.write ---

WriteStart(h) ==
  /\ op = "idle"
  /\ runState = "running"
  /\ ops < MaxOps
  /\ h \in Handles
  /\ handles[h].state \in {"open", "retired"}
  /\ handles[h].write
  /\ ops' = ops + 1
  /\ IF handles[h].state = "retired"
     THEN \* DriverState.handle throws ESTALE
       /\ UNCHANGED <<beVars, drvVars, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE
       /\ handles' = [handles EXCEPT ![h].drafting = TRUE]
       /\ IF draft.active
          THEN \* Reuse existing draft; track if a stale (unretired) handle wrote into it
            /\ draft' = [draft EXCEPT !.hasBytes = TRUE,
                                      !.fromStale = @ \/ (handles[h].openGen < driverGen)]
            /\ UNCHANGED <<beVars, closed, timer, driverGen, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>
          ELSE \* draftFor awaits fs.stat(path)
            /\ op' = "write_stat"
            /\ opH' = h
            /\ opMode' = "none"
            /\ opDraft' = NoDraft
            /\ UNCHANGED <<beVars, draft, closed, timer, driverGen, runVars, lateVars, ghostVars, otherOps, timeouts>>

WriteStatReply ==
  /\ op = "write_stat"
  /\ IF beExists
     THEN \* Create draft for existing file and emit bytes
       /\ draft' = [active |-> TRUE, created |-> FALSE, exclusive |-> FALSE,
                    gen |-> driverGen,
                    fromStale |-> (handles[opH].openGen < driverGen),
                    hasBytes |-> TRUE]
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, handles, closed, timer, driverGen, runVars, lateVars, ghostVars, cntVars>>
     ELSE \* ENOENT
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>

\* --- DriverState.read ---

ReadStart(h) ==
  /\ op = "idle"
  /\ runState = "running"
  /\ ops < MaxOps
  /\ h \in Handles
  /\ handles[h].state \in {"open", "retired"}
  /\ ops' = ops + 1
  /\ IF handles[h].state = "retired"
     THEN \* ESTALE
       /\ UNCHANGED <<beVars, drvVars, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE IF draft.active
     THEN \* finish(path) before reading
       /\ opDraft' = draft
       /\ draft' = NoDraft
       /\ closed' = FALSE
       /\ op' = "finish"
       /\ opH' = h
       /\ opMode' = "fin_read"
       /\ UNCHANGED <<beVars, handles, timer, driverGen, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE \* Direct readFile (no state change)
       /\ UNCHANGED <<beVars, drvVars, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>

\* --- DriverState.release ---

Release(h) ==
  /\ op = "idle"
  /\ runState \in {"running", "ending"}
  /\ h \in Handles
  /\ handles[h].state \in {"open", "retired"}
  /\ LET hRec == handles[h]
         nextHandles == [handles EXCEPT ![h] = NoHandle]
         stillWriting == \E k \in Handles : nextHandles[k].state = "open" /\ nextHandles[k].drafting
     IN
     /\ handles' = nextHandles
     /\ IF ~hRec.drafting \/ stillWriting \/ ~draft.active
        THEN
          /\ UNCHANGED <<beVars, draft, closed, timer, driverGen, opVars, runVars, lateVars, ghostVars, cntVars>>
        ELSE IF WriteBehind
        THEN \* DriverState.later: add to closed, arm timer
          /\ closed' = TRUE
          /\ timer' = TRUE
          /\ UNCHANGED <<beVars, draft, driverGen, opVars, runVars, lateVars, ghostVars, cntVars>>
        ELSE \* Commit immediately at close
          /\ opDraft' = draft
          /\ draft' = NoDraft
          /\ closed' = FALSE
          /\ op' = "finish"
          /\ opH' = 0
          /\ opMode' = "fin_rel"
          /\ UNCHANGED <<beVars, timer, driverGen, runVars, lateVars, ghostVars, cntVars>>

\* --- DriverState.unlink ---

UnlinkStart ==
  /\ op = "idle"
  /\ runState = "running"
  /\ ops < MaxOps
  /\ ops' = ops + 1
  /\ IF draft.active /\ ~Writing
     THEN \* Abandon unowned draft; if draft.created, returns without rm
       /\ opDraft' = draft
       /\ draft' = NoDraft
       /\ closed' = FALSE
       /\ op' = "abandon"
       /\ opH' = 0
       /\ opMode' = IF draft.created THEN "ab_unlink_created" ELSE "ab_unlink_exist"
       /\ UNCHANGED <<beVars, handles, timer, driverGen, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE IF draft.active
     THEN \* Active writer: finish(at) then rm
       /\ opDraft' = draft
       /\ draft' = NoDraft
       /\ closed' = FALSE
       /\ op' = "finish"
       /\ opH' = 0
       /\ opMode' = "fin_unlink"
       /\ UNCHANGED <<beVars, handles, timer, driverGen, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE IF beExists
     THEN \* No draft, file exists -> fs.rm(at)
       /\ op' = "unlink_rm"
       /\ opH' = 0
       /\ opMode' = "none"
       /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, otherOps, timeouts>>
     ELSE \* ENOENT
       /\ UNCHANGED <<beVars, drvVars, opVars, runVars, lateVars, ghostVars, otherOps, timeouts>>

UnlinkRmOk ==
  /\ op = "unlink_rm"
  /\ beExists' = FALSE
  /\ beIno' = 0
  /\ beOwner' = "none"
  /\ beGen' = 0
  /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
  /\ UNCHANGED <<beNextIno, bePartial, drvVars, runVars, lateVars, ghostVars, cntVars>>

UnlinkRmTimeout ==
  /\ op = "unlink_rm"
  /\ timeouts < Timeouts
  /\ timeouts' = timeouts + 1
  /\ lateRm' = TRUE
  /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
  /\ UNCHANGED <<beVars, drvVars, runVars, lateExcl, lateCommit, ghostVars, ops, otherOps>>

\* --- DriverState.truncateTo(path, 0) via setattr({ size: 0 }) ---

TruncateStart ==
  /\ AllowTruncate
  /\ op = "idle"
  /\ runState = "running"
  /\ ops < MaxOps
  /\ draft.active /\ draft.hasBytes /\ ~Writing
  /\ ops' = ops + 1
  /\ opDraft' = draft
  /\ draft' = NoDraft
  /\ closed' = FALSE
  /\ op' = "trunc_abandon"
  /\ opH' = 0
  /\ opMode' = "none"
  /\ UNCHANGED <<beVars, handles, timer, driverGen, runVars, lateVars, ghostVars, otherOps, timeouts>>

TruncateReply ==
  /\ op = "trunc_abandon"
  /\ IF opDraft.created \/ beExists
     THEN
       LET fresh == [active |-> TRUE, created |-> opDraft.created, exclusive |-> FALSE,
                     gen |-> opDraft.gen, fromStale |-> FALSE, hasBytes |-> FALSE]
       IN
       IF FixTruncateSchedule
       THEN
         IF WriteBehind
         THEN
           /\ draft' = fresh
           /\ closed' = TRUE
           /\ timer' = TRUE
           /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
           /\ UNCHANGED <<beVars, handles, driverGen, runVars, lateVars, ghostVars, cntVars>>
         ELSE
           /\ opDraft' = fresh
           /\ draft' = NoDraft
           /\ closed' = FALSE
           /\ op' = "finish"
           /\ opH' = 0
           /\ opMode' = "fin_rel"
           /\ UNCHANGED <<beVars, handles, timer, driverGen, runVars, lateVars, ghostVars, cntVars>>
       ELSE \* Main: sets fresh draft without calling later() or finish()!
         /\ draft' = fresh
         /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
         /\ UNCHANGED <<beVars, handles, closed, timer, driverGen, runVars, lateVars, ghostVars, cntVars>>
     ELSE \* Non-created draft whose backing file was removed externally -> stat ENOENT
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>

\* --- Draft.finish() and Draft.abandon() replies ---

FinishOk ==
  /\ op = "finish"
  /\ ApplyDraftCommit(opDraft)
  /\ IF opMode = "fin_unlink"
     THEN
       /\ op' = "unlink_rm"
       /\ opMode' = "none"
       /\ opDraft' = NoDraft
       /\ UNCHANGED <<drvVars, opH, runVars, lateVars, badClaimOpen, badConfirmedClaim, cntVars>>
     ELSE
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<drvVars, runVars, lateVars, badClaimOpen, badConfirmedClaim, cntVars>>

FinishTimeout ==
  /\ op = "finish"
  /\ timeouts < Timeouts
  /\ timeouts' = timeouts + 1
  /\ lateCommit' = TRUE
  /\ landTimedOut' = (landTimedOut \/ (opMode = "fin_land"))
  /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
  /\ UNCHANGED <<beVars, drvVars, runState, landRound, lateExcl, lateRm, ghostVars, ops, otherOps>>

AbandonOk ==
  /\ op = "abandon"
  /\ IF opMode = "ab_unlink_exist" /\ beExists
     THEN
       /\ op' = "unlink_rm"
       /\ opMode' = "none"
       /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, opH, runVars, lateVars, ghostVars, cntVars>>
     ELSE
       /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
       /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, cntVars>>

AbandonTimeout ==
  /\ op = "abandon"
  /\ timeouts < Timeouts
  /\ timeouts' = timeouts + 1
  /\ op' = "idle" /\ opH' = 0 /\ opMode' = "none" /\ opDraft' = NoDraft
  /\ UNCHANGED <<beVars, drvVars, runVars, lateVars, ghostVars, ops, otherOps>>

\* --- Write-behind timer (DriverState.flush(FALSE)) ---

TimerFire ==
  /\ op = "idle"
  /\ timer
  /\ timer' = FALSE
  /\ IF closed /\ ~Writing /\ draft.active
     THEN
       /\ opDraft' = draft
       /\ draft' = NoDraft
       /\ closed' = FALSE
       /\ op' = "finish"
       /\ opH' = 0
       /\ opMode' = "fin_flush"
       /\ UNCHANGED <<beVars, handles, driverGen, runVars, lateVars, ghostVars, cntVars>>
     ELSE \* stopTimers + closed.clear(), nothing to finish (or skipped because Writing)
       /\ closed' = FALSE
       /\ UNCHANGED <<beVars, handles, draft, driverGen, opVars, runVars, lateVars, ghostVars, cntVars>>

\* --- Run exit & landed(driver) (src/cloudflare/computer.ts) ---

RunEnd ==
  /\ op = "idle"
  /\ runState = "running"
  /\ runState' = "ending"
  /\ landRound' = 0
  /\ UNCHANGED <<beVars, drvVars, opVars, landTimedOut, lateVars, ghostVars, cntVars>>

LandStep ==
  /\ op = "idle"
  /\ runState = "ending"
  /\ IF landRound >= LandingRounds \/ (landRound > 0 /\ ~draft.active)
     THEN \* landed(driver) returns -> Run.exit()
       /\ runState' = "exited"
       /\ UNCHANGED <<beVars, drvVars, opVars, landRound, landTimedOut, lateVars, ghostVars, cntVars>>
     ELSE \* Round of driver.flush(FixLandOpen)
       /\ landRound' = landRound + 1
       /\ timer' = FALSE
       /\ closed' = FALSE
       /\ IF FixLandOpen /\ draft.active
          THEN
            /\ opDraft' = draft
            /\ draft' = NoDraft
            /\ op' = "finish"
            /\ opH' = 0
            /\ opMode' = "fin_land"
            /\ UNCHANGED <<beVars, handles, driverGen, runState, landTimedOut, lateVars, ghostVars, cntVars>>
          ELSE IF ~FixLandOpen /\ closed /\ ~Writing /\ draft.active
          THEN
            /\ opDraft' = draft
            /\ draft' = NoDraft
            /\ op' = "finish"
            /\ opH' = 0
            /\ opMode' = "fin_land"
            /\ UNCHANGED <<beVars, handles, driverGen, runState, landTimedOut, lateVars, ghostVars, cntVars>>
          ELSE \* Nothing flushed in this round (pre-ba985481 skips open drafts!)
            /\ UNCHANGED <<beVars, handles, draft, driverGen, opVars, runState, landTimedOut, lateVars, ghostVars, cntVars>>

\* --- External writer (workspace.fs or another mount) ---

OtherRemove ==
  /\ otherOps < OtherOps
  /\ beExists
  /\ otherOps' = otherOps + 1
  /\ beExists' = FALSE
  /\ beIno' = 0
  /\ beOwner' = "none"
  /\ beGen' = 0
  /\ UNCHANGED <<beNextIno, bePartial, drvVars, opVars, runVars, lateVars, ghostVars, ops, timeouts>>

OtherCreate ==
  /\ otherOps < OtherOps
  /\ otherOps' = otherOps + 1
  /\ beExists' = TRUE
  /\ beIno' = beNextIno
  /\ beNextIno' = beNextIno + 1
  /\ beOwner' = "other"
  /\ beGen' = 0
  /\ UNCHANGED <<bePartial, drvVars, opVars, runVars, lateVars, ghostVars, ops, timeouts>>

\* --- Late backend effects after timeouts ---

LateExclApply ==
  /\ lateExcl
  /\ lateExcl' = FALSE
  /\ IF ~beExists
     THEN
       /\ beExists' = TRUE
       /\ beIno' = beNextIno
       /\ beNextIno' = beNextIno + 1
       /\ beOwner' = "excl"
       /\ beGen' = driverGen
       /\ UNCHANGED <<bePartial, drvVars, opVars, runVars, lateRm, lateCommit, ghostVars, cntVars>>
     ELSE
       /\ UNCHANGED <<beVars, drvVars, opVars, runVars, lateRm, lateCommit, ghostVars, cntVars>>

LateRmApply ==
  /\ lateRm
  /\ lateRm' = FALSE
  /\ beExists' = FALSE
  /\ beIno' = 0
  /\ beOwner' = "none"
  /\ beGen' = 0
  /\ UNCHANGED <<beNextIno, bePartial, drvVars, opVars, runVars, lateExcl, lateCommit, ghostVars, cntVars>>

LateCommitApply ==
  /\ lateCommit
  /\ lateCommit' = FALSE
  /\ beExists' = TRUE
  /\ beIno' = IF beExists THEN beIno ELSE beNextIno
  /\ beNextIno' = IF beExists THEN beNextIno ELSE beNextIno + 1
  /\ beOwner' = "driver"
  /\ UNCHANGED <<beGen, bePartial, drvVars, opVars, runVars, lateExcl, lateRm, ghostVars, cntVars>>

Next ==
  \/ \E h \in Handles, m \in {"excl", "plain", "write", "read"} : OpenStart(h, m)
  \/ OpenLstat
  \/ OpenExclOk
  \/ OpenExclExists
  \/ OpenExclTimeout
  \/ OpenRetireOk
  \/ OpenRetireTimeout
  \/ \E h \in Handles : WriteStart(h)
  \/ WriteStatReply
  \/ \E h \in Handles : ReadStart(h)
  \/ \E h \in Handles : Release(h)
  \/ UnlinkStart
  \/ UnlinkRmOk
  \/ UnlinkRmTimeout
  \/ TruncateStart
  \/ TruncateReply
  \/ FinishOk
  \/ FinishTimeout
  \/ AbandonOk
  \/ AbandonTimeout
  \/ TimerFire
  \/ RunEnd
  \/ LandStep
  \/ OtherRemove
  \/ OtherCreate
  \/ LateExclApply
  \/ LateRmApply
  \/ LateCommitApply

Spec == Init /\ [][Next]_vars

\* --- Invariants ---

TypeOK ==
  /\ beExists \in BOOLEAN
  /\ beIno \in 0..(MaxGen + OtherOps + Timeouts + 2)
  /\ beOwner \in {"none", "other", "excl", "plain", "driver"}
  /\ bePartial \in BOOLEAN
  /\ closed \in BOOLEAN
  /\ timer \in BOOLEAN
  /\ op \in {"idle", "open_lstat", "open_excl_write", "open_retire",
             "write_stat", "finish", "abandon", "unlink_rm", "trunc_abandon"}
  /\ runState \in {"running", "ending", "exited"}
  /\ landRound \in 0..LandingRounds
  /\ landTimedOut \in BOOLEAN

ClaimFirst == ~badClaimOpen

NoStaleDraft == ~badStaleDraft

StaleRefuse == ~badStaleHandle

ConfirmedClaim == ~badConfirmedClaim

NoPartialCommit == ~bePartial

\* Whenever a draft exists with writeBehind enabled, no writer handle is open, and
\* no driver op is running, the path must be queued in closed with a timer armed.
WriteBehindScheduled ==
  (WriteBehind /\ op = "idle" /\ draft.active /\ ~WriterOpen) => (closed /\ timer)

\* Once a run's exit event has fired (without a backend timeout during landing),
\* no draft remains uncommitted.
ExitLanded ==
  (runState = "exited" /\ ~landTimedOut) => ~draft.active

\* When closed is FALSE and a flush just ran (timer is FALSE), no stale timer stays armed.
IdleNoTimer ==
  (runState = "exited" /\ ~draft.active /\ ~closed) => ~timer

====
