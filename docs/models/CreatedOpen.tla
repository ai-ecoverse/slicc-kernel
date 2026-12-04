---- MODULE CreatedOpen ----
(* A regular-file create and the initial guest description on a shared root with
   distinguishable child handles. Two possible files, one peer arrival, one
   requested access. Does not model mounted drivers, append or copied moves.
   Claim is the checked create or its collision. Stamp is stampNew's sidecar
   transaction; Fail loses the create before it can return a receipt. Publish
   is the successful creation callback (the sync bridge retains it in Created).
   Take consumes that grant; Check compares the claimed child at installation.
   Install binds the file, not a fresh lookup. Between Check and Install the
   name can already have changed again. The direct caller keeps the same grant
   on its own stack. Existing checks a collision winner with ordinary rights; the peer's file is unreadable.
   This models distinct objects, not enduring Chrome handle identity after
   a physical replacement whose metadata commit fails.
   Code:
     src/fs/opfs.ts OpfsFs.createExclusive fa9e2a9d
     src/fs/opfs.ts OpfsFs.stampNew 5dc239e8
     src/fs/opfs.ts OpfsFs.createdFile 1bb867d2
     src/fs/dac.ts Created.take 820c0480
     src/realm/sync-fs-dispatch.ts registerHold 88e87af5
     src/kernel/process.ts WasmProcess.installCreation 01c4e195
     src/kernel/vfs-file.ts VfsNode.bindCreation 0098d7d1
*)
EXTENDS Naturals
CONSTANTS FixHandle, FixRights, FixOnce
VARIABLES phase, name, stamped, grant, asked, fd, installed, exclusive
vars == <<phase, name, stamped, grant, asked, fd, installed, exclusive>>
Init == /\ phase = "missing" /\ name = "none" /\ stamped = FALSE /\ grant = FALSE
        /\ asked = "read" /\ fd = "none" /\ installed = 0 /\ exclusive \in BOOLEAN
Peer == /\ name # "peer" /\ name' = "peer"
        /\ UNCHANGED <<phase, stamped, grant, asked, fd, installed, exclusive>>
Claim == /\ phase = "missing"
         /\ phase' = IF name = "none" THEN "claimed" ELSE IF exclusive THEN "end" ELSE "collision"
         /\ name' = IF name = "none" THEN "ours" ELSE name
         /\ UNCHANGED <<stamped, grant, asked, fd, installed, exclusive>>
Stamp == /\ phase = "claimed" /\ stamped' = TRUE /\ phase' = "committed"
         /\ UNCHANGED <<name, grant, asked, fd, installed, exclusive>>
Fail == /\ phase \in {"claimed", "committed", "offered"} /\ phase' = "end" /\ grant' = FALSE
        /\ UNCHANGED <<name, stamped, asked, fd, installed, exclusive>>
Publish == /\ phase = "committed" /\ phase' = "offered" /\ grant' = TRUE
           /\ UNCHANGED <<name, stamped, asked, fd, installed, exclusive>>
Take == /\ phase = "offered" /\ grant /\ asked' \in {"read", "write"}
        /\ phase' = IF ~FixRights \/ asked' = "read" THEN "taken" ELSE "end"
        /\ grant' = ~FixOnce
        /\ UNCHANGED <<name, stamped, fd, installed, exclusive>>
Check == /\ phase = "taken" /\ phase' = IF name = "ours" THEN "checked" ELSE "end"
         /\ UNCHANGED <<name, stamped, grant, asked, fd, installed, exclusive>>
Install == /\ phase = "checked" /\ installed < 2
           /\ fd' = IF FixHandle THEN "ours" ELSE name
           /\ installed' = installed + 1 /\ phase' = IF grant THEN "offered" ELSE "end"
           /\ UNCHANGED <<name, stamped, grant, asked, exclusive>>
Existing == /\ phase = "collision" /\ phase' = "end"
            /\ fd' = "none"
            /\ UNCHANGED <<name, stamped, grant, asked, installed, exclusive>>
Next == Claim \/ Peer \/ Stamp \/ Fail \/ Publish \/ Take \/ Check \/ Install \/ Existing
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"missing", "claimed", "committed", "offered", "taken", "checked", "collision", "end"}
          /\ name \in {"none", "ours", "peer"} /\ fd \in {"none", "ours", "peer"}
          /\ stamped \in BOOLEAN /\ grant \in BOOLEAN /\ exclusive \in BOOLEAN
          /\ asked \in {"read", "write"} /\ installed \in 0..2
CommittedGrant == (grant \/ installed > 0) => stamped
CreatedObject == installed > 0 => fd = "ours"
OnlyInitialAccess == phase = "checked" => asked = "read"
SingleUse == installed <= 1
====
