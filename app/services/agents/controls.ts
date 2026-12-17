// What keeps the agents in check across reviews and jobs: a kill switch,
// a daily spending cap, and an audit trail in a channel.
//
// Both live in memory, so a restart resumes the agents and resets the day's
// spend. The per-review and per-job caps still hold.

export interface AuditSink {
  sendMessage(channelId: string, message: string, rootId?: string): Promise<unknown>;
}

export class AgentControls {
  pausedBy?: string;
  private day = "";
  private spent = 0;

  constructor(
    private maxDailyCostUsd: number,
    private audit?: { channelId: string; sink: AuditSink; dryRun: boolean },
    private log: (message: string) => void = () => {},
    private now: () => Date = () => new Date(),
  ) {}

  get paused(): boolean {
    return this.pausedBy !== undefined;
  }

  pause(by: string): void {
    this.pausedBy = by;
  }

  resume(): void {
    this.pausedBy = undefined;
  }

  private rollOver(): void {
    const today = this.now().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.spent = 0;
    }
  }

  addCost(usd: number): void {
    this.rollOver();
    this.spent += Math.max(usd, 0);
  }

  spentToday(): number {
    this.rollOver();
    return this.spent;
  }

  get budget(): number {
    return this.maxDailyCostUsd;
  }

  // Why new work can't start, or null if it can.
  refusal(): string | null {
    if (this.paused) {
      return `The agents are paused (by ${this.pausedBy}). An admin can resume them with \`!agents resume\`.`;
    }
    if (this.spentToday() >= this.maxDailyCostUsd) {
      return `Today's model budget of $${this.maxDailyCostUsd.toFixed(2)} is spent. Try again tomorrow, or ask an admin to raise agents.max_daily_cost_usd.`;
    }
    return null;
  }

  // One line in the audit channel. Never throws.
  async record(line: string): Promise<void> {
    this.log(`audit: ${line}`);
    if (!this.audit || this.audit.dryRun) return;
    try {
      await this.audit.sink.sendMessage(this.audit.channelId, line);
    } catch {
      this.log("audit: posting to the audit channel failed");
    }
  }
}
