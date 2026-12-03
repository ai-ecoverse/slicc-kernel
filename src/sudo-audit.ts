import { auditField, commandDisplay } from './sudoers.ts';

export interface SudoDecision {
  user: string;
  tty: string;
  cwd: string;
  target: string;
  argv: readonly string[];
  allowed: string;
  reason?: string;
}

const RETAINED = 256;

export class SudoAudit {
  private readonly lines: string[] = [];

  snapshot(): string[] {
    return this.lines.slice();
  }

  async record(d: SudoDecision, denied?: string): Promise<void> {
    const kind = denied === undefined ? d.allowed : `DENIED=${auditField(denied)}`;
    const prefix = `sudo: ${auditField(d.user)} : TTY=${auditField(d.tty)} ; PWD=${auditField(d.cwd, 768)} ; USER=${auditField(d.target)} ; ${kind} ; COMMAND=`;
    const line = await commandDisplay(prefix, d.argv);
    if (this.lines.length === RETAINED) this.lines.shift();
    this.lines.push(line);
  }
}
