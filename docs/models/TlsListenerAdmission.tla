---- MODULE TlsListenerAdmission ----
(* TLS admission at one kernel listener shared by two worker processes. Take is the synchronous
   capacity check, dequeue and reservation in accept; Install binds the fd or unwinds the slot.
   An exit between these steps cancels the uninstalled endpoint. Secure leaves the slot held
   while JS queues and validates the result. Finish represents delivery, closing a wrapper's
   undelivered connection, timeout or fd removal. Exit also drops accepted fds when dup or fork
   keeps the open file alive. No fairness, time bound or handshake outcome is assumed.

   Code:
     src/process/js/js-listener-accepts.ts ListenerAccepts.detach c0a52444
     src/kernel/socket.ts KernelSocket.acceptReady 4d425544
     src/kernel/socket.ts KernelSocket.accept 8de54c39
     src/kernel/socket.ts KernelSocket.trackAdmission 0b8a0051
     src/kernel/socket.ts KernelSocket.deliver b95a7039
     src/kernel/socket.ts KernelSocket.releaseAdmission 98d35fe8
     src/kernel/socket-syscalls.ts accept 079d6c7c
*)
EXTENDS Naturals, FiniteSets
CONSTANTS Workers, Endpoints, Limit, FixShared, FixPending, FixRemove
VARIABLES phase, owner, reserved, alive
vars == <<phase, owner, reserved, alive>>
Holding == {e \in Endpoints : phase[e] \in {"installing", "pending", "ready"}}
TypeOK == /\ phase \in [Endpoints -> {"queued", "installing", "pending", "ready", "delivered", "closed"}]
          /\ owner \in [Endpoints -> Workers \cup {"none"}]
          /\ reserved \subseteq Endpoints
          /\ alive \subseteq Workers
Bounded == Cardinality(Holding) <= Limit
Accounted == reserved = Holding
Init == /\ phase = [e \in Endpoints |-> "queued"]
        /\ owner = [e \in Endpoints |-> "none"]
        /\ reserved = {}
        /\ alive = Workers
Take(w, e) == /\ w \in alive /\ phase[e] = "queued"
              /\ Cardinality(IF FixShared THEN reserved ELSE {x \in reserved : owner[x] = w}) < Limit
              /\ phase' = [phase EXCEPT ![e] = "installing"]
              /\ owner' = [owner EXCEPT ![e] = w]
              /\ reserved' = reserved \cup {e}
              /\ UNCHANGED alive
Install(e) == /\ phase[e] = "installing" /\ owner[e] \in alive
              /\ phase' = [phase EXCEPT ![e] = "pending"]
              /\ UNCHANGED <<owner, reserved, alive>>
Secure(e) == /\ phase[e] = "pending"
             /\ phase' = [phase EXCEPT ![e] = "ready"]
             /\ reserved' = IF FixPending THEN reserved ELSE reserved \ {e}
             /\ UNCHANGED <<owner, alive>>
Finish(e, result) == /\ e \in Holding
                     /\ result = "closed" \/ (result = "delivered" /\ phase[e] = "ready")
                     /\ phase' = [phase EXCEPT ![e] = result]
                     /\ reserved' = reserved \ {e}
                     /\ UNCHANGED <<owner, alive>>
Exit(w) == LET mine == {e \in Holding : owner[e] = w}
           IN /\ w \in alive
              /\ alive' = alive \ {w}
              /\ phase' = [e \in Endpoints |-> IF e \in mine THEN "closed" ELSE phase[e]]
              /\ reserved' = IF FixRemove THEN reserved \ mine ELSE reserved
              /\ UNCHANGED owner
Next == \/ \E e \in Endpoints : \/ \E w \in Workers : Take(w, e)
                               \/ Install(e) \/ Secure(e)
                               \/ \E result \in {"closed", "delivered"} : Finish(e, result)
        \/ \E w \in Workers : Exit(w)
Spec == Init /\ [][Next]_vars
====
