import { KernelError } from './fd-table.ts';
import type { SigInfo } from './signals.ts';
import type { KernelTty } from './tty.ts';

export interface JobMember {
  pid: number;
  pgid: number;
  sid: number;

  signal(sig: number, info?: SigInfo): void;

  execParent?: number;

  ppid?: number;

  execed?: boolean;

  shownAs?: number;
}

export interface TerminalClaim {
  tty: KernelTty;
  attach(pid: number): void;
  release(): void;
}

export class JobTable {
  private readonly reserved = new Map<KernelTty, TerminalClaim>();
  private readonly members = new Map<number, JobMember>();

  private readonly handoffs = new Map<number, { by: number; reclaimed: boolean }>();
  private readonly foreground = new Map<KernelTty, number>();

  private readonly terminals = new Map<number, KernelTty>();

  keyboard = false;

  add(
    pid: number,
    parentPid: number | undefined,
    signal: (sig: number, info?: SigInfo) => void,
    terminal?: KernelTty
  ): JobMember {
    const parent = parentPid === undefined ? undefined : this.members.get(parentPid);
    if (!parent && terminal) this.terminals.set(pid, terminal);
    const member: JobMember = {
      pid,
      ppid: parent?.pid,
      pgid: parent?.pgid ?? pid,
      sid: parent?.sid ?? pid,
      signal,
    };
    this.members.set(pid, member);
    return member;
  }

  list(): JobMember[] {
    return [...this.members.values()];
  }

  remove(pid: number): void {
    const member = this.members.get(pid);
    this.members.delete(pid);
    if (member) this.prune(member.pgid);
  }

  private prune(pgid: number): void {
    if (![...this.members.values()].some((m) => m.pgid === pgid)) this.handoffs.delete(pgid);
  }

  exec(pid: number, child: number, adopt = false): void {
    const member = this.members.get(child);
    if (member && adopt) member.shownAs = this.shown(pid);
    if (member) member.execParent = pid;
    const execer = this.members.get(pid);
    if (execer) execer.execed = true;
  }

  above(pid: number | undefined): Set<number> {
    const found = new Set<number>();
    for (let at = pid; at !== undefined && !found.has(at); at = this.members.get(at)?.ppid)
      found.add(at);
    return found;
  }

  shown(pid: number): number {
    let member = this.members.get(pid);
    for (let up = member; up; up = this.members.get(up.execParent ?? -1)) member = up;
    return member?.pid ?? pid;
  }

  shownParent(pid: number): number | undefined {
    const parent = this.members.get(this.shown(pid))?.ppid;
    return parent === undefined ? undefined : this.shown(parent);
  }

  sessionOf(pgid: number): number | undefined {
    for (const member of this.members.values()) if (member.pgid === pgid) return member.sid;
    return undefined;
  }

  join(pid: number, pgid: number): void {
    const sid = this.sessionOf(pgid);
    if (sid === undefined) throw new KernelError('ESRCH');
    const member = this.member(pid);
    member.pgid = pgid;
    member.sid = sid;
  }

  lead(pid: number): void {
    this.member(pid).pgid = this.idOf(pid);
  }

  pgidOf(pid: number): number | undefined {
    return this.members.get(pid)?.pgid;
  }

  sidOf(pid: number): number | undefined {
    return this.members.get(pid)?.sid;
  }

  private member(pid: number): JobMember {
    const member = this.members.get(pid);
    if (!member) throw new KernelError('ESRCH');
    return member;
  }

  idOf(pid: number): number {
    return this.members.get(pid)?.shownAs ?? pid;
  }

  execParentOf(pid: number): number | undefined {
    return this.members.get(pid)?.execParent;
  }

  private byId(id: number): JobMember {
    for (const member of this.members.values()) if (member.shownAs === id) return member;
    return this.member(id);
  }

  setpgid(caller: number, pid: number, pgid: number): void {
    const me = this.idOf(caller);
    const target = this.byId(pid || me);
    const id = this.idOf(target.pid);
    const group = pgid || id;
    if (group < 0) throw new KernelError('EINVAL');
    const self = this.member(caller);
    if (id !== me) {
      if (target.ppid === undefined || this.idOf(target.ppid) !== me) {
        throw new KernelError('ESRCH');
      }
      if (target.execed) throw new KernelError('EACCES');
    }
    if (target.sid !== self.sid) throw new KernelError('EPERM');
    if (id === target.sid) throw new KernelError('EPERM');

    const exists = [...this.members.values()].some((m) => m.pgid === group && m.sid === target.sid);
    if (group !== id && !exists) throw new KernelError('EPERM');
    const left = target.pgid;
    target.pgid = group;
    this.prune(left);
  }

  get handoffCount(): number {
    return this.handoffs.size;
  }

  getpgid(caller: number, pid: number): number {
    return this.byId(pid || this.idOf(caller)).pgid;
  }

  getsid(caller: number, pid: number): number {
    return this.byId(pid || this.idOf(caller)).sid;
  }

  setsid(pid: number): number {
    const member = this.member(pid);
    const id = this.idOf(pid);
    if (member.pgid === id) throw new KernelError('EPERM');
    const left = member.pgid;
    member.sid = id;
    member.pgid = id;
    this.terminals.delete(id);
    this.prune(left);
    return id;
  }

  terminalNamed(name: string): KernelTty | undefined {
    return this.knownTerminals().find((tty) => tty.name === name);
  }

  terminalNames(): string[] {
    return this.knownTerminals().flatMap((tty) => (tty.name ? [tty.name] : []));
  }

  private knownTerminals(): KernelTty[] {
    return [...new Set([...this.terminals.values(), ...this.foreground.keys()])];
  }

  controllingTerminal(pid: number): KernelTty | null | undefined {
    const member = this.members.get(pid);
    return member && (this.terminals.get(member.sid) ?? null);
  }

  reserveTerminal(tty: KernelTty): TerminalClaim | undefined {
    if (this.reserved.has(tty) || [...this.terminals.values()].includes(tty)) return undefined;
    const release = () => {
      if (this.reserved.get(tty) === claim) this.reserved.delete(tty);
    };
    const claim: TerminalClaim = {
      tty,
      release,
      attach: (pid) => {
        if (this.reserved.get(tty) !== claim) return;
        release();
        this.acquireTerminal(pid, tty);
      },
    };
    this.reserved.set(tty, claim);
    return claim;
  }

  acquireTerminal(pid: number, tty: KernelTty): boolean {
    const member = this.members.get(pid);
    const id = this.idOf(pid);
    if (!member || member.sid !== id || this.terminals.has(id)) return false;
    if (this.reserved.has(tty) || [...this.terminals.values()].includes(tty)) return false;
    this.terminals.set(id, tty);
    this.foreground.set(tty, member.pgid);
    return true;
  }

  killGroup(
    pgid: number,
    sig: number,
    may: (pid: number) => boolean = () => true,
    info?: SigInfo
  ): boolean {
    const group = [...this.members.values()].filter((m) => m.pgid === pgid);
    const targets = group.filter((m) => may(m.pid));
    if (targets.length === 0 && group.length > 0) throw new KernelError('EPERM');
    const pids = new Set(targets.map((m) => m.pid));
    if (sig !== 0) {
      for (const m of targets)
        if (m.execParent === undefined || !pids.has(m.execParent)) m.signal(sig, info);
    }
    return targets.length > 0;
  }

  tcgetpgrp(tty: KernelTty, fallback: number): number {
    return this.foreground.get(tty) ?? fallback;
  }

  foregroundOf(pid: number): number {
    const tty = this.controllingTerminal(pid);
    return tty ? this.tcgetpgrp(tty, this.member(pid).sid) : -1;
  }

  tcsetpgrp(caller: number, tty: KernelTty, pgid: number, settling = false): void {
    const self = this.member(caller);
    const inSession = [...this.members.values()].some((m) => m.pgid === pgid && m.sid === self.sid);
    if (!inSession) throw new KernelError('EPERM');
    const current = this.foreground.get(tty);
    if (settling && pgid === self.pgid && current !== pgid && this.reclaimed(pgid, caller)) return;
    const by = this.shown(caller);
    if (pgid !== self.pgid) this.handoffs.set(pgid, { by, reclaimed: false });
    else if (current !== undefined) {
      const handoff = this.handoffs.get(current);
      if (handoff?.by === by) handoff.reclaimed = true;
    }
    this.foreground.set(tty, pgid);
  }

  private reclaimed(pgid: number, caller: number): boolean {
    const handoff = this.handoffs.get(pgid);
    return handoff?.reclaimed === true && handoff.by === this.shownParent(caller);
  }

  signalOwnedForeground(tty: KernelTty, sig: number): void {
    const pgid = this.foreground.get(tty);
    if (pgid !== undefined) this.killGroup(pgid, sig);
  }

  signalForeground(tty: KernelTty, fallback: number, sig: number): void {
    this.killGroup(this.tcgetpgrp(tty, fallback), sig);
  }

  fromKeyboard(send: () => void): void {
    this.keyboard = true;
    try {
      send();
    } finally {
      this.keyboard = false;
    }
  }
}
