---- MODULE TlsListenerDelivery ----
(* One fixed-policy listener with backlog one, two process fd tables and two valid endpoints.
   Admit dequeues and reserves. Authenticate publishes kernel session metadata for that endpoint.
   Wait and Cancel never allocate an fd. Claim is a nonblocking kernel call: only a successful
   fd installation releases the reservation; an unavailable fd leaves the item ready. Closing or
   exiting one acceptor does not close the kernel-owned endpoint while another listener ref lives.
   Finish can discard an incomplete handshake. No process-to-process descriptor transfer is modelled.
   Selectable listeners are outside this protocol. Progress assumes a continuously enabled claim
   runs and the active acceptor has fd capacity; handshake success and per-worker FIFO are not promised.

   Code:
     src/kernel/socket-syscalls.ts accept bb87fd7e
     src/kernel/socket-syscalls.ts claimSecure aca0dbb9
     src/kernel/socket-syscalls.ts waitForClaim 532c9fe7
     src/kernel/net/tls-server.ts FixedSessions.put a55f0bcc
     src/kernel/net/tls-server.ts FixedSessions.take b74163e6
     src/kernel/net/tls-server.ts FixedSessions.close 748eab20
     src/kernel/socket.ts KernelSocket.deliver b95a7039
*)
EXTENDS Naturals, FiniteSets
CONSTANTS Workers, Endpoints, FixFair, FixBound, FixCancel
VARIABLES phase, starter, alive, waiting, admitted, deliveries
vars == <<phase, starter, alive, waiting, admitted, deliveries>>
Ready == {e \in Endpoints : phase[e] = "ready"}
Held == {e \in Endpoints : phase[e] \in {"pending", "ready"}}
Init == /\ phase = [e \in Endpoints |-> "queued"]
        /\ starter = [e \in Endpoints |-> "none"]
        /\ alive = Workers /\ waiting = {} /\ admitted = {} /\ deliveries = {}
Admit(w,e) == /\ w \in alive /\ phase[e] = "queued" /\ admitted = {}
              /\ phase' = [phase EXCEPT ![e] = "pending"]
              /\ starter' = [starter EXCEPT ![e] = w]
              /\ admitted' = {e}
              /\ UNCHANGED <<alive, waiting, deliveries>>
Authenticate(e) == /\ phase[e] = "pending" /\ phase' = [phase EXCEPT ![e] = "ready"]
                   /\ admitted' = IF FixBound THEN admitted ELSE admitted \ {e}
                   /\ UNCHANGED <<starter, alive, waiting, deliveries>>
Finish(e) == /\ phase[e] = "pending" /\ phase' = [phase EXCEPT ![e] = "closed"]
             /\ admitted' = admitted \ {e} /\ UNCHANGED <<starter, alive, waiting, deliveries>>
Wait(w) == /\ w \in alive /\ w \notin waiting /\ waiting' = waiting \cup {w}
           /\ UNCHANGED <<phase, starter, alive, admitted, deliveries>>
Cancel(w) == /\ w \in waiting /\ waiting' = waiting \ {w}
             /\ admitted' = IF FixCancel THEN admitted ELSE admitted \ Ready
             /\ UNCHANGED <<phase, starter, alive, deliveries>>
Claim(w,e) == /\ w \in waiting /\ e \in Ready /\ (FixFair \/ starter[e] = w)
              /\ phase' = [phase EXCEPT ![e] = "delivered"]
              /\ admitted' = admitted \ {e} /\ waiting' = waiting \ {w}
              /\ deliveries' = deliveries \cup {<<w,e>>} /\ UNCHANGED <<alive, starter>>
Exit(w) == /\ w \in alive /\ alive' = alive \ {w} /\ waiting' = waiting \ {w}
           /\ phase' = [e \in Endpoints |-> IF alive' = {} /\ e \in Held THEN "closed" ELSE phase[e]]
           /\ admitted' = IF alive' = {} THEN {} ELSE admitted
           /\ UNCHANGED <<starter, deliveries>>
Next == \/ \E w \in Workers, e \in Endpoints : Admit(w,e) \/ Claim(w,e)
        \/ \E e \in Endpoints : Authenticate(e) \/ Finish(e)
        \/ \E w \in Workers : Wait(w) \/ Cancel(w) \/ Exit(w)
Spec == Init /\ [][Next]_vars /\ WF_vars(\E w \in Workers, e \in Endpoints : Claim(w,e))
TypeOK == /\ waiting \subseteq alive /\ alive \subseteq Workers /\ admitted \subseteq Endpoints
          /\ phase \in [Endpoints -> {"queued", "pending", "ready", "delivered", "closed"}]
Bound == admitted = Held /\ Cardinality(admitted) <= 1
Once == \A e \in Endpoints : Cardinality({w \in Workers : <<w,e>> \in deliveries}) = (IF phase[e] = "delivered" THEN 1 ELSE 0)
Progress == \A e \in Endpoints : (e \in Ready /\ waiting # {}) ~> (e \notin Ready \/ waiting = {})
====
